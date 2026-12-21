/**
 * Deliberately wrong, for the experiment of item O1.4 only (RESOURCE_MODE=unsafe): the check
 * and the change of the resource are two separate steps without a lock, so two workers can
 * read the same number of free rooms and write the same result. Never used otherwise.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { InventoryError, type Price, type Stay } from '../inventory/inventory';

/** Widens the window between reading and writing so that the race shows up in every run. */
const GAP_MS = 100;

export async function reserveNightsUnsafe(
  client: PoolClient,
  roomTypeId: string,
  stay: Stay,
): Promise<Price> {
  const { rows } = await client.query<{ night: string; available: number; price_minor: bigint }>(
    `SELECT night, available, price_minor FROM room_night
      WHERE room_type_id = $1 AND night >= $2::date AND night < $2::date + $3::int
        AND NOT closed
      ORDER BY night`,
    [roomTypeId, stay.checkIn, stay.nights],
  );
  const first = rows[0];
  if (!first || rows.length !== stay.nights) {
    throw new InventoryError('not_on_sale');
  }
  if (rows.some((night) => night.available < 1)) {
    throw new InventoryError('sold_out');
  }
  await sleep(GAP_MS);
  for (const night of rows) {
    await client.query(
      'UPDATE room_night SET available = $3 WHERE room_type_id = $1 AND night = $2',
      [roomTypeId, night.night, night.available - 1],
    );
  }
  return {
    totalMinor: rows.reduce((sum, night) => sum + night.price_minor, 0n),
    firstNightMinor: first.price_minor,
  };
}
