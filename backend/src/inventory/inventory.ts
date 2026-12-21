/**
 * The only code that spends and returns room nights. Every caller locks the nights of a room
 * type in date order, so concurrent transactions queue instead of deadlocking.
 */
import type { PoolClient } from 'pg';

export interface Stay {
  checkIn: string;
  nights: number;
}

export interface Price {
  totalMinor: bigint;
  firstNightMinor: bigint;
}

export class InventoryError extends Error {
  constructor(readonly reason: 'not_on_sale' | 'sold_out') {
    super(reason);
  }
}

const STAY_NIGHTS = `room_type_id = $1 AND night >= $2::date AND night < $2::date + $3::int`;

/** Takes one room for every night of the stay, or throws and takes nothing. */
export async function reserveNights(
  client: PoolClient,
  roomTypeId: string,
  stay: Stay,
): Promise<Price> {
  const range = [roomTypeId, stay.checkIn, stay.nights];
  const { rows } = await client.query<{
    available: number;
    price_minor: bigint;
    closed: boolean;
  }>(
    `SELECT available, price_minor, closed FROM room_night
      WHERE ${STAY_NIGHTS} ORDER BY night FOR UPDATE`,
    range,
  );
  const first = rows[0];
  if (!first || rows.length !== stay.nights) {
    throw new InventoryError('not_on_sale');
  }
  if (rows.some((night) => night.closed || night.available < 1)) {
    throw new InventoryError('sold_out');
  }
  // conditional write: holds even if the check above is ever changed
  const updated = await client.query(
    `UPDATE room_night SET available = available - 1
      WHERE ${STAY_NIGHTS} AND available > 0 AND NOT closed`,
    range,
  );
  if (updated.rowCount !== stay.nights) {
    throw new InventoryError('sold_out');
  }
  return {
    totalMinor: rows.reduce((sum, night) => sum + night.price_minor, 0n),
    firstNightMinor: first.price_minor,
  };
}

/** Returns the rooms of several stays of one room type. The caller must do it only once. */
export async function releaseStays(
  client: PoolClient,
  roomTypeId: string,
  stays: Stay[],
): Promise<void> {
  if (stays.length === 0) {
    return;
  }
  await client.query(
    `WITH released AS (
       SELECT s.check_in + g.i AS night, count(*)::int AS rooms
         FROM unnest($2::date[], $3::int[]) AS s (check_in, nights),
              generate_series(0, s.nights - 1) AS g (i)
        GROUP BY 1
     ), locked AS (
       SELECT n.night, released.rooms
         FROM room_night n JOIN released USING (night)
        WHERE n.room_type_id = $1
        ORDER BY n.night
          FOR UPDATE OF n
     )
     UPDATE room_night n SET available = n.available + locked.rooms
       FROM locked
      WHERE n.room_type_id = $1 AND n.night = locked.night`,
    [roomTypeId, stays.map((stay) => stay.checkIn), stays.map((stay) => stay.nights)],
  );
}
