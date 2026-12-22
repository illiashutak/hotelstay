import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { User } from '../accounts/current-user';
import { expireHolds } from '../bookings/expire-holds';
import { UUID } from '../bookings/cursor';
import { fingerprint, runIdempotent } from '../bookings/idempotency';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';
import { appendEvent } from '../platform/outbox';
import { problem } from '../platform/problem';
import { type Operation, OPERATION_COLUMNS } from './operation';

/** The API side of long operations: it records the intention and never calls outside. */
@Injectable()
export class OperationsService {
  constructor(
    private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  /** A repeat with the same key returns the same operation and starts nothing. */
  async prepay(user: User, bookingId: string, key: string): Promise<Operation> {
    await this.expireOverdue(user, bookingId);
    const result = await runIdempotent(
      this.database,
      {
        userId: user.id,
        operation: 'createPrepayment',
        key,
        fingerprint: fingerprint([bookingId]),
        ttlSeconds: this.config.idempotencyTtlSeconds,
      },
      async (client) => ({ status: 202, body: await this.start(client, user, bookingId) }),
    );
    if (result.status !== 202) {
      throw problem(result.status, (result.body as { detail: string }).detail);
    }
    if (result.replayed) {
      this.logger.info('idempotent replay', { operation: 'createPrepayment' });
    }
    return result.body as Operation;
  }

  /** The current state of an own operation; a foreign one looks like a missing one. */
  async get(user: User, id: string): Promise<Operation> {
    const [operation] = UUID.test(id)
      ? await this.database.query<Operation>(
          `SELECT ${OPERATION_COLUMNS} FROM operation WHERE id = $1 AND user_id = $2`,
          [id, user.id],
        )
      : [];
    if (!operation) {
      throw problem(404, 'no such operation');
    }
    return operation;
  }

  private async expireOverdue(user: User, bookingId: string): Promise<void> {
    if (!UUID.test(bookingId)) {
      return;
    }
    const [own] = await this.database.query<{ room_type_id: string }>(
      'SELECT room_type_id FROM booking WHERE id = $1 AND user_id = $2',
      [bookingId, user.id],
    );
    if (own) {
      await expireHolds(this.database, own.room_type_id);
    }
  }

  private async start(client: PoolClient, user: User, bookingId: string): Promise<Operation> {
    // the lock makes two prepayments of one booking queue here
    const booking = UUID.test(bookingId)
      ? (
          await client.query<{ status: string; version: number; alive: boolean }>(
            `SELECT status, version, coalesce(expires_at > now(), false) AS alive
               FROM booking WHERE id = $1 AND user_id = $2 FOR UPDATE`,
            [bookingId, user.id],
          )
        ).rows[0]
      : undefined;
    if (!booking) {
      throw problem(404, 'no such booking');
    }
    if (booking.status !== 'held' || !booking.alive) {
      const state = booking.status === 'held' ? 'expired' : booking.status;
      throw problem(409, `the booking is ${state}, it does not wait for a prepayment`);
    }
    const { rows } = await client.query<Operation>(
      `INSERT INTO operation (user_id, booking_id, kind) VALUES ($1, $2, 'prepayment')
       ON CONFLICT (booking_id) WHERE status <> 'failed' DO NOTHING
       RETURNING ${OPERATION_COLUMNS}`,
      [user.id, bookingId],
    );
    const [operation] = rows;
    if (!operation) {
      throw problem(409, 'a prepayment of this booking is already in progress');
    }
    await appendEvent(client, {
      type: 'prepayment.requested',
      entityId: bookingId,
      entityVersion: booking.version,
      data: { operation_id: operation.id },
    });
    return operation;
  }
}
