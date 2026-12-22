/**
 * The handler of `prepayment.requested`. The charge happens outside any transaction; everything
 * it leads to (the operation, the booking, the mark of the processed event, the next event and the
 * notification) commits together. Repeated deliveries and crashes are safe: the gateway key is
 * the operation id, and a finished operation is never settled again.
 *
 * Locks are always taken in the order booking, then operation.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { type BeforeApplicationShutdown, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { expireHolds } from '../bookings/expire-holds';
import { notify } from '../notifications/notify';
import { Database } from '../platform/database';
import { Faults } from '../platform/faults';
import { JsonLogger } from '../platform/json-logger';
import { minorToJson } from '../platform/money';
import { appendEvent, type DomainEvent } from '../platform/outbox';
import { type ChargeResult, Gateway, TemporaryFailure } from './gateway';
import { finished, type OperationStatus } from './operation';

export const HANDLER = 'prepayment';

interface Job {
  operationId: string;
  bookingId: string;
  userId: string;
  roomTypeId: string;
  amountMinor: bigint;
  currency: string;
}

interface Target extends Job {
  operationStatus: OperationStatus;
  bookingStatus: string;
  bookingVersion: number;
  /** The hold has not run out yet. */
  alive: boolean;
}

@Injectable()
export class PrepaymentHandler implements BeforeApplicationShutdown {
  private readonly stop = new AbortController();

  constructor(
    private readonly database: Database,
    private readonly gateway: Gateway,
    private readonly faults: Faults,
    private readonly logger: JsonLogger,
  ) {}

  beforeApplicationShutdown(): void {
    this.stop.abort();
  }

  /** Resolves when the event needs no further delivery. */
  async handle(event: DomainEvent, heartbeat: () => Promise<void>): Promise<void> {
    if (event.type !== 'prepayment.requested') {
      return;
    }
    const job = await this.claim(event.id, String(event.data['operation_id']));
    if (!job) {
      return;
    }
    // the broker must not take this consumer for dead while the gateway is slow
    const beat = setInterval(() => void heartbeat().catch(() => undefined), 1000);
    let result: ChargeResult;
    try {
      result = await this.charge(job);
    } finally {
      clearInterval(beat);
    }
    this.faults.hit('after_external_before_commit');
    await expireHolds(this.database, job.roomTypeId);
    await this.settle(event.id, job.operationId, result);
  }

  /**
   * Marks the operation running. A hold that ran out before the first call is failed here,
   * without charging; once a call may have been made, only the gateway can tell the outcome.
   */
  private claim(eventId: string, operationId: string): Promise<Job | undefined> {
    return this.database.transaction(async (client) => {
      const target = await this.lock(client, eventId, operationId);
      if (!target || finished(target.operationStatus)) {
        await this.mark(client, eventId);
        return undefined;
      }
      if (target.operationStatus === 'pending') {
        if (target.bookingStatus !== 'held' || !target.alive) {
          await this.fail(client, target, `the booking is ${state(target)}, nothing was charged`);
          await this.mark(client, eventId);
          return undefined;
        }
        await client.query(
          `UPDATE operation SET status = 'running', version = version + 1, updated_at = now()
            WHERE id = $1`,
          [operationId],
        );
      }
      return target;
    });
  }

  /** Asks until the gateway gives a final answer, with the same key every time. */
  private async charge(job: Job): Promise<ChargeResult> {
    const payment = {
      booking_id: job.bookingId,
      amount_minor: minorToJson(job.amountMinor),
      currency: job.currency,
    };
    for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
      try {
        return await this.gateway.charge(job.operationId, payment);
      } catch (error) {
        if (!(error instanceof TemporaryFailure)) {
          throw error;
        }
        const pause = Math.max(delay, error.retryAfterMs);
        this.logger.warn(`${error.message}; operation ${job.operationId} again in ${pause} ms`);
        // a shutdown rejects the wait: the event is not acknowledged and comes back
        await sleep(pause, undefined, { signal: this.stop.signal });
      }
    }
  }

  private settle(eventId: string, operationId: string, result: ChargeResult): Promise<void> {
    return this.database.transaction(async (client) => {
      // a concurrent delivery of the same event waits here and then finds the mark
      if (!(await this.mark(client, eventId))) {
        return;
      }
      const target = await this.lock(client, eventId, operationId);
      if (!target || finished(target.operationStatus)) {
        return;
      }
      if (result.status === 'rejected') {
        await this.fail(client, target, result.reason);
      } else if (target.bookingStatus !== 'held' || !target.alive) {
        // confirmation is allowed only before expires_at; the money is already taken
        const reason = `the booking is ${state(target)}, the payment has to be refunded`;
        await this.fail(client, target, reason, true);
      } else {
        await this.succeed(client, target, result.effect_id);
      }
    });
  }

  private async succeed(client: PoolClient, target: Target, effectId: string): Promise<void> {
    const version = target.bookingVersion + 1;
    await client.query(`UPDATE booking SET status = 'confirmed', version = $2 WHERE id = $1`, [
      target.bookingId,
      version,
    ]);
    await this.finish(client, target.operationId, 'succeeded', {
      effect_id: effectId,
      amount_minor: minorToJson(target.amountMinor),
      currency: target.currency,
    });
    await appendEvent(client, {
      type: 'prepayment.succeeded',
      entityId: target.bookingId,
      entityVersion: version,
      data: { operation_id: target.operationId, effect_id: effectId },
    });
    const { rows } = await client.query<{ name: string }>(
      `SELECT p.name FROM booking_package bp JOIN service_package p ON p.id = bp.package_id
        WHERE bp.booking_id = $1 ORDER BY p.id`,
      [target.bookingId],
    );
    await notify(client, target.userId, 'booking.confirmed', {
      booking_id: target.bookingId,
      operation_id: target.operationId,
      // absent in the payloads of the previous version and of bookings without services
      ...(rows.length > 0 ? { packages: rows.map((row) => row.name) } : {}),
    });
  }

  private async fail(
    client: PoolClient,
    target: Target,
    reason: string,
    refundRequired = false,
  ): Promise<void> {
    await this.finish(client, target.operationId, 'failed', {
      reason,
      ...(refundRequired ? { refund_required: true } : {}),
    });
    await notify(client, target.userId, 'prepayment.failed', {
      booking_id: target.bookingId,
      operation_id: target.operationId,
      reason,
    });
  }

  private async finish(
    client: PoolClient,
    operationId: string,
    status: 'succeeded' | 'failed',
    result: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `UPDATE operation SET status = $2, result = $3, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [operationId, status, JSON.stringify(result)],
    );
    this.logger.info('operation.finished', { operation_id: operationId, status, ...result });
  }

  /** The operation with its booking, both locked; undefined if the event names none. */
  private async lock(
    client: PoolClient,
    eventId: string,
    operationId: string,
  ): Promise<Target | undefined> {
    const found = await client.query<{ booking_id: string }>(
      'SELECT booking_id FROM operation WHERE id = $1',
      [operationId],
    );
    const bookingId = found.rows[0]?.booking_id;
    if (!bookingId) {
      this.logger.warn(`event ${eventId} names no operation`);
      return undefined;
    }
    const booking = await client.query<{
      room_type_id: string;
      status: string;
      version: number;
      alive: boolean;
      prepayment_minor: bigint;
      currency: string;
    }>(
      `SELECT room_type_id, status, version, coalesce(expires_at > clock_timestamp(), false) AS alive,
              prepayment_minor, currency
         FROM booking WHERE id = $1 FOR UPDATE`,
      [bookingId],
    );
    const operation = await client.query<{ user_id: string; status: OperationStatus }>(
      'SELECT user_id, status FROM operation WHERE id = $1 FOR UPDATE',
      [operationId],
    );
    const [b, o] = [booking.rows[0]!, operation.rows[0]!];
    return {
      operationId,
      bookingId,
      userId: o.user_id,
      operationStatus: o.status,
      roomTypeId: b.room_type_id,
      bookingStatus: b.status,
      bookingVersion: b.version,
      alive: b.alive,
      amountMinor: b.prepayment_minor,
      currency: b.currency,
    };
  }

  /** Marks the event processed by this handler; false if it already is. */
  private async mark(client: PoolClient, eventId: string): Promise<boolean> {
    const inserted = await client.query(
      `INSERT INTO processed_message (handler, event_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [HANDLER, eventId],
    );
    return inserted.rowCount === 1;
  }
}

function state(target: Target): string {
  return target.bookingStatus === 'held' ? 'expired' : target.bookingStatus;
}
