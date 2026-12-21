import type { Database } from '../platform/database';
import { releaseStays } from '../inventory/inventory';

/**
 * Ends the holds of a room type that were not paid in time and returns their nights. It runs in
 * its own transaction before the nights are read or booked. The status in the row changes under
 * a row lock, so the nights of a hold are returned exactly once.
 */
export async function expireHolds(database: Database, roomTypeId: string): Promise<void> {
  await database.transaction(async (client) => {
    const { rows } = await client.query<{ check_in: string; nights: number }>(
      `WITH overdue AS (
         SELECT id FROM booking
          WHERE room_type_id = $1 AND status = 'held' AND expires_at <= now()
          ORDER BY id
            FOR UPDATE
       )
       UPDATE booking b SET status = 'expired', version = b.version + 1
         FROM overdue
        WHERE b.id = overdue.id
       RETURNING b.check_in, b.nights`,
      [roomTypeId],
    );
    await releaseStays(
      client,
      roomTypeId,
      rows.map((row) => ({ checkIn: row.check_in, nights: row.nights })),
    );
  });
}
