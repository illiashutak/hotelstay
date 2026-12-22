/**
 * The second step of the change of lab 6: bookings written before it get services_minor = 0, a
 * batch per transaction, so no row is locked for long. Run after the previous version is gone:
 *   docker compose run --rm --no-deps app-a node dist/bookings/backfill-services.js
 */
import { loadConfig } from '../platform/config';
import { Database } from '../platform/database';

export async function backfillServices(
  database: Database,
  batch: number,
  onBatch: (filled: number) => void = () => undefined,
): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await database.query(
      `UPDATE booking SET services_minor = 0 WHERE id IN
         (SELECT id FROM booking WHERE services_minor IS NULL ORDER BY id LIMIT $1 FOR UPDATE)
       RETURNING id`,
      [batch],
    );
    if (rows.length === 0) {
      return total;
    }
    total += rows.length;
    onBatch(rows.length);
  }
}

async function main(): Promise<void> {
  const database = new Database(loadConfig(process.env));
  const batch = Number(process.env['BACKFILL_BATCH'] || 500);
  const total = await backfillServices(database, batch, (filled) =>
    process.stdout.write(`batch: ${filled}\n`),
  );
  process.stdout.write(`filled: ${total}\n`);
  await database.onApplicationShutdown();
}

if (require.main === module) {
  void main();
}
