import type { Database } from '../platform/database';
import type { DomainEvent, EventType } from '../platform/outbox';

interface OutboxRow {
  id: string;
  type: EventType;
  entity_id: string;
  entity_version: number;
  occurred_at: Date;
  data: Record<string, unknown>;
}

/**
 * Sends the oldest unpublished events and marks them after the broker has confirmed them. The
 * rows stay locked meanwhile, and another publisher skips them. A crash leaves them unpublished,
 * so they are sent again with the same id.
 */
export function publishBatch(
  database: Database,
  send: (events: DomainEvent[]) => Promise<void>,
  limit = 50,
): Promise<number> {
  return database.transaction(async (client) => {
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, type, entity_id, entity_version, occurred_at, data FROM outbox
        WHERE published_at IS NULL
        ORDER BY seq
        LIMIT $1
          FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) {
      return 0;
    }
    await send(rows.map((row) => ({ ...row, occurred_at: row.occurred_at.toISOString() })));
    await client.query(
      'UPDATE outbox SET published_at = clock_timestamp() WHERE id = ANY($1::uuid[])',
      [rows.map((row) => row.id)],
    );
    return rows.length;
  });
}
