import { Injectable } from '@nestjs/common';
import { Database } from '../platform/database';
import { daysBetween, isDate } from '../platform/dates';
import { problem } from '../platform/problem';

const MAX_NIGHTS = 62;

export interface Closing {
  room_type_id: string;
  from: string;
  to: string;
  closed_nights: number;
  /** Bookings that already hold one of these nights; they stay as they are. */
  affected_bookings: number;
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
      await client.query(
        `SELECT 1 FROM room_night
          WHERE room_type_id = $1 AND night >= $2::date AND night < $3::date
          ORDER BY night FOR UPDATE`,
        range,
      );
      const closed = await client.query(
        `UPDATE room_night SET closed = true
          WHERE room_type_id = $1 AND night >= $2::date AND night < $3::date`,
        range,
      );
      const affected = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM booking
          WHERE room_type_id = $1 AND status IN ('held', 'confirmed')
            AND check_in < $3::date AND check_in + nights > $2::date`,
        range,
      );
      return {
        room_type_id: roomTypeId,
        from,
        to,
        closed_nights: closed.rowCount ?? 0,
        affected_bookings: affected.rows[0]?.count ?? 0,
      };
    });
  }
}
