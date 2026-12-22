/**
 * The transactional outbox: an event is a row written by the transaction that changes the state,
 * so there is no event without the change and no change without the event.
 */
import type { PoolClient } from 'pg';

export type EventType =
  | 'booking.created'
  | 'booking.cancelled'
  | 'prepayment.requested'
  | 'prepayment.succeeded'
  /** From the allocator of DPC to the Web side, which answers with room.ready. */
  | 'room.assigned'
  | 'room.ready'
  /** For one user, to the gateways: goes to the `notifications` topic. */
  | 'notification';

export interface NewEvent {
  type: EventType;
  /** The booking, or the user of a notification: the key, so their events keep their order. */
  entityId: string;
  entityVersion: number;
  data?: Record<string, unknown>;
}

/** What travels through the broker; the id is the same in every publication. */
export interface DomainEvent {
  id: string;
  type: EventType;
  entity_id: string;
  entity_version: number;
  occurred_at: string;
  data: Record<string, unknown>;
}

export async function appendEvent(client: PoolClient, event: NewEvent): Promise<void> {
  await client.query(
    `INSERT INTO outbox (type, entity_id, entity_version, data) VALUES ($1, $2, $3, $4)`,
    [event.type, event.entityId, event.entityVersion, JSON.stringify(event.data ?? {})],
  );
}
