import { Injectable } from '@nestjs/common';
import { Database } from '../platform/database';
import { problem } from '../platform/problem';

export interface RoomNightState {
  room_type_id: string;
  rooms: number;
  invariant_ok: boolean;
  nights: { night: string; available: number; booked: number }[];
}

@Injectable()
export class RoomNightService {
  constructor(private readonly database: Database) {}

  /** The resource as both channels see it, read by one statement and therefore consistent. */
  async state(roomTypeId: string): Promise<RoomNightState> {
    const rows = await this.database.query<{
      rooms: number;
      night: string;
      available: number;
      booked: number;
    }>(
      `WITH stays AS (
         SELECT check_in, nights FROM booking
          WHERE room_type_id = $1 AND status IN ('held', 'confirmed')
         UNION ALL
         SELECT check_in, nights FROM channel_booking WHERE room_type_id = $1
       ), taken AS (
         SELECT check_in + i AS night, count(*)::int AS booked
           FROM stays, generate_series(0, nights - 1) AS i
          GROUP BY 1
       )
       SELECT n.rooms, n.night, n.available, coalesce(t.booked, 0) AS booked
         FROM room_night n LEFT JOIN taken t USING (night)
        WHERE n.room_type_id = $1
        ORDER BY n.night`,
      [roomTypeId],
    );
    const [first] = rows;
    if (!first) {
      throw problem(404, 'no such room type');
    }
    return {
      room_type_id: roomTypeId,
      rooms: first.rooms,
      // no night is oversold, and the counter agrees with the bookings that exist
      invariant_ok: rows.every(
        (row) => row.booked <= row.rooms && row.available === row.rooms - row.booked,
      ),
      nights: rows
        .filter((row) => row.booked > 0 || row.available !== row.rooms)
        .map(({ night, available, booked }) => ({ night, available, booked })),
    };
  }
}
