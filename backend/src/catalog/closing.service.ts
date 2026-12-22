import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { notify } from '../notifications/notify';
import { Database } from '../platform/database';
import { daysBetween, isDate } from '../platform/dates';
import { problem } from '../platform/problem';

const MAX_NIGHTS = 62;

export interface Closing {
  room_type_id: string;
  from: string;
  to: string;
  closed_nights: number;
  /** Bookings that hold one of these nights; they stay, and their guests are told. */
  affected_bookings: number;
}

interface Affected {
  id: string;
  user_id: string;
  check_in: string;
  nights: number;
  /** It holds a night that this request has closed; a repeated request tells nobody again. */
  newly_hit: boolean;
}

/** The cheapest other room type of the hotel that is free for every night of the booking. */
async function suggestion(
  client: PoolClient,
  closedType: string,
  stay: Affected,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT t.id FROM room_type t JOIN room_night n ON n.room_type_id = t.id
      WHERE t.hotel_id = (SELECT hotel_id FROM room_type WHERE id = $1) AND t.id <> $1
        AND n.night >= $2::date AND n.night < $2::date + $3::int
        AND n.available > 0 AND NOT n.closed
      GROUP BY t.id HAVING count(*) = $3::int
      ORDER BY sum(n.price_minor), t.id
      LIMIT 1`,
    [closedType, stay.check_in, stay.nights],
  );
  return rows[0]?.id ?? null;
}

/** A room type is closed for repair: its nights [from, to) are no longer sold. */
@Injectable()
export class ClosingService {
  constructor(private readonly database: Database) {}

  async close(roomTypeId: string, body: unknown): Promise<Closing> {
    const { from, to, ...rest } = (body ?? {}) as Record<string, unknown>;
    if (!isDate(from) || !isDate(to) || Object.keys(rest).length > 0) {
      throw problem(422, 'the body must be {"from": date, "to": date}');
    }
    const length = daysBetween(from, to);
    if (length < 1 || length > MAX_NIGHTS) {
      throw problem(422, `to must be 1 to ${MAX_NIGHTS} days after from`);
    }
    return this.database.transaction(async (client) => {
      const found = await client.query('SELECT 1 FROM room_type WHERE id = $1', [roomTypeId]);
      if (!found.rowCount) {
        throw problem(404, 'no such room type');
      }
      const range = [roomTypeId, from, to];
      // the order of a booking: by date, so the two cannot block each other
      const locked = await client.query(
        `SELECT 1 FROM room_night
          WHERE room_type_id = $1 AND night >= $2::date AND night < $3::date
          ORDER BY night FOR UPDATE`,
        range,
      );
      const newly = await client.query<{ night: string }>(
        `UPDATE room_night SET closed = true
          WHERE room_type_id = $1 AND night >= $2::date AND night < $3::date AND NOT closed
         RETURNING night`,
        range,
      );
      // ordered by user, so two closings lock the notification counters in one order
      const affected = await client.query<Affected>(
        `SELECT id, user_id, check_in, nights,
                EXISTS (SELECT 1 FROM unnest($4::date[]) AS n (night)
                         WHERE n.night >= check_in AND n.night < check_in + nights) AS newly_hit
           FROM booking
          WHERE room_type_id = $1 AND status IN ('held', 'confirmed')
            AND check_in < $3::date AND check_in + nights > $2::date
          ORDER BY user_id, id`,
        [...range, newly.rows.map((row) => row.night)],
      );
      for (const booking of affected.rows.filter((row) => row.newly_hit)) {
        await notify(client, booking.user_id, 'room_type.closed', {
          booking_id: booking.id,
          room_type_id: roomTypeId,
          from,
          to,
          suggested_room_type_id: await suggestion(client, roomTypeId, booking),
        });
      }
      return {
        room_type_id: roomTypeId,
        from,
        to,
        closed_nights: locked.rowCount ?? 0,
        affected_bookings: affected.rows.length,
      };
    });
  }
}
