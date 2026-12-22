/**
 * A notification is written by the transaction of the change it reports. The counter row of the
 * user is locked until the commit, so positions appear in order and without gaps.
 */
import type { PoolClient } from 'pg';
import { appendEvent } from '../platform/outbox';

export async function notify(
  client: PoolClient,
  userId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  const { rows } = await client.query<{ last_position: bigint }>(
    `INSERT INTO notification_counter (user_id, last_position) VALUES ($1, 1)
     ON CONFLICT (user_id) DO UPDATE SET last_position = notification_counter.last_position + 1
     RETURNING last_position`,
    [userId],
  );
  const position = rows[0]!.last_position;
  await client.query(
    'INSERT INTO notification (user_id, position, type, data) VALUES ($1, $2, $3, $4)',
    [userId, position, type, JSON.stringify(data)],
  );
  // carried to the gateways by the publisher; its time is the time of this transaction too
  await appendEvent(client, {
    type: 'notification',
    entityId: userId,
    entityVersion: Number(position),
    data: { kind: type, payload: data },
  });
}
