/** SQL of the partner channel: the accepted requests and their confirmation. */
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { InventoryError, reserveNights } from '../inventory/inventory';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import type { ChannelBookingInput } from './channel-input';
import { reserveNightsUnsafe } from './reserve-unsafe';

export type State = 'queued' | 'processing' | 'done' | 'rejected' | 'failed';

export interface RequestRow extends Record<string, unknown> {
  request_id: string;
  room_type_id: string;
  check_in: string;
  nights: number;
  state: State;
  reason: string | null;
  booking_id: string | null;
  received_ns: bigint;
  started_ns: bigint | null;
  finished_ns: bigint | null;
  delivered_ns: bigint | null;
}

/** The monotonic clock: unlike the time of day it never jumps. */
export const monotonicNs = (): bigint => process.hrtime.bigint();

@Injectable()
export class ChannelStore {
  constructor(
    private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** False when a request with this id was already accepted. */
  async insert(input: ChannelBookingInput, receivedNs: bigint): Promise<boolean> {
    const rows = await this.database.query(
      `INSERT INTO channel_request
         (request_id, room_type_id, check_in, nights, accepted_by, received_ns, guest_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (request_id) DO NOTHING
       RETURNING request_id`,
      [
        input.requestId,
        input.roomTypeId,
        input.checkIn,
        input.nights,
        this.config.instance,
        receivedNs,
        input.guestId ?? null,
      ],
    );
    return rows.length === 1;
  }

  async start(requestId: string): Promise<void> {
    await this.database.query(
      `UPDATE channel_request SET state = 'processing', started_ns = $2 WHERE request_id = $1`,
      [requestId, monotonicNs()],
    );
  }

  /**
   * The critical section of the local pool: takes the nights, records the booking and ends the
   * request in one transaction. Returns the time of completion.
   */
  async confirm(input: ChannelBookingInput): Promise<bigint> {
    return this.database.transaction(async (client) => {
      await this.book(client, input);
      const finished = monotonicNs();
      await client.query(
        `UPDATE channel_request SET state = 'done', finished_ns = $2 WHERE request_id = $1`,
        [input.requestId, finished],
      );
      return finished;
    });
  }

  /**
   * The receiver of the effect of a task, keyed by request_id: the protection against a repeat,
   * the change of the resource and the record of the decision are one transaction. A repeated
   * delivery gets the recorded decision and changes nothing else. Undefined for no such request.
   */
  async applyEffect(requestId: string): Promise<Applied | undefined> {
    return this.database.transaction(async (client) => {
      // The unique key is the guard: a concurrent delivery waits here until the first commits.
      const inserted = await client.query(
        `INSERT INTO channel_effect (request_id)
         SELECT request_id FROM channel_request WHERE request_id = $1
         ON CONFLICT (request_id) DO NOTHING
         RETURNING request_id`,
        [requestId],
      );
      if (inserted.rows.length === 0) {
        const again = await client.query<Effect>(
          `UPDATE channel_effect SET deliveries = deliveries + 1 WHERE request_id = $1
           RETURNING request_id, decision, reason, booking_id, deliveries`,
          [requestId],
        );
        const [effect] = again.rows;
        return effect && { effect, first: false };
      }
      const request = (
        await client.query<RequestRow>(
          `SELECT request_id, room_type_id, check_in, nights, state, reason, received_ns
             FROM channel_request WHERE request_id = $1 FOR UPDATE`,
          [requestId],
        )
      ).rows[0]!;
      const open = request.state === 'queued' || request.state === 'processing';
      let decision: Effect['decision'] = 'done';
      let reason: string | null = null;
      let bookingId: string | null = null;
      if (!open) {
        // ended without an effect, e.g. interrupted by a restart: it stays so
        decision = request.state as Effect['decision'];
        reason = request.reason;
      } else {
        await client.query('SAVEPOINT reservation');
        try {
          bookingId = await this.book(client, {
            requestId,
            roomTypeId: request.room_type_id,
            checkIn: request.check_in,
            nights: request.nights,
          });
        } catch (error) {
          if (!(error instanceof Rejection)) {
            throw error;
          }
          await client.query('ROLLBACK TO SAVEPOINT reservation');
          decision = 'rejected';
          reason = error.reason;
        }
      }
      const finished = monotonicNs();
      if (open) {
        await client.query(
          `UPDATE channel_request SET state = $2, reason = $3, finished_ns = $4
            WHERE request_id = $1`,
          [requestId, decision, reason, finished],
        );
      }
      const recorded = await client.query<Effect>(
        `UPDATE channel_effect SET decision = $2, reason = $3, booking_id = $4
          WHERE request_id = $1
         RETURNING request_id, decision, reason, booking_id, deliveries`,
        [requestId, decision, reason, bookingId],
      );
      const completionMs = open ? Number(finished - request.received_ns) / 1e6 : undefined;
      return { effect: recorded.rows[0]!, first: true, completionMs };
    });
  }

  /** Records that the effect of a request can never be applied. */
  async failEffect(requestId: string, reason: string): Promise<void> {
    await this.database.transaction(async (client) => {
      await client.query(
        `INSERT INTO channel_effect (request_id, decision, reason) VALUES ($1, 'failed', $2)
         ON CONFLICT (request_id) DO NOTHING`,
        [requestId, reason],
      );
      await client.query(
        `UPDATE channel_request SET state = 'failed', reason = $2, finished_ns = $3
          WHERE request_id = $1 AND state IN ('queued', 'processing')`,
        [requestId, reason, monotonicNs()],
      );
    });
  }

  /** Takes the nights and records the booking inside the given transaction. */
  private async book(client: PoolClient, input: ChannelBookingInput): Promise<string> {
    const found = await client.query<{ currency: string; today: string }>(
      `SELECT h.currency, (now() AT TIME ZONE h.tz)::date AS today
         FROM room_type t JOIN hotel h ON h.id = t.hotel_id WHERE t.id = $1`,
      [input.roomTypeId],
    );
    const [roomType] = found.rows;
    if (!roomType) {
      throw new Rejection('unknown_room_type');
    }
    if (input.checkIn < roomType.today) {
      throw new Rejection('past_date');
    }
    const reserve = this.config.resourceMode === 'unsafe' ? reserveNightsUnsafe : reserveNights;
    let price;
    try {
      price = await reserve(client, input.roomTypeId, input);
    } catch (error) {
      throw error instanceof InventoryError ? new Rejection(error.reason) : error;
    }
    const booked = await client.query<{ booking_id: string }>(
      `INSERT INTO channel_booking
         (request_id, room_type_id, check_in, nights, total_minor, currency)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING booking_id`,
      [
        input.requestId,
        input.roomTypeId,
        input.checkIn,
        input.nights,
        price.totalMinor,
        roomType.currency,
      ],
    );
    return booked.rows[0]!.booking_id;
  }

  /**
   * Marks a request handed to a task. The receiver may already have ended it: then only the mark
   * of the start is added.
   */
  async submitted(requestId: string, startedNs: bigint): Promise<void> {
    await this.database.query(
      `UPDATE channel_request
          SET state = CASE WHEN state = 'queued' THEN 'processing' ELSE state END,
              started_ns = coalesce(started_ns, $2)
        WHERE request_id = $1`,
      [requestId, startedNs],
    );
  }

  /** Requests of this instance whose tasks are still unfinished. */
  async unfinishedTasks(): Promise<string[]> {
    const rows = await this.database.query<{ request_id: string }>(
      `SELECT request_id FROM channel_request WHERE accepted_by = $1 AND state = 'processing'`,
      [this.config.instance],
    );
    return rows.map((row) => row.request_id);
  }

  async end(requestId: string, state: 'rejected' | 'failed', reason: string): Promise<bigint> {
    const finished = monotonicNs();
    await this.database.query(
      `UPDATE channel_request SET state = $2, reason = $3, finished_ns = $4
        WHERE request_id = $1 AND state IN ('queued', 'processing')`,
      [requestId, state, reason, finished],
    );
    return finished;
  }

  /** The request; the first reading of a final state records when the result was delivered. */
  async deliver(requestId: string): Promise<RequestRow | undefined> {
    await this.database.query(
      `UPDATE channel_request SET delivered_ns = $2
        WHERE request_id = $1 AND delivered_ns IS NULL
          AND state IN ('done', 'rejected', 'failed')`,
      [requestId, monotonicNs()],
    );
    const [row] = await this.database.query<RequestRow>(
      `SELECT r.request_id, r.room_type_id, r.check_in, r.nights, r.state, r.reason,
              b.booking_id, r.received_ns, r.started_ns, r.finished_ns, r.delivered_ns
         FROM channel_request r LEFT JOIN channel_booking b USING (request_id)
        WHERE r.request_id = $1`,
      [requestId],
    );
    return row;
  }

  /**
   * The queue lives in memory: what this instance had accepted before a restart is lost. A task
   * already in the broker is not lost, so with tasks only the queued requests are.
   */
  async failInterrupted(states: State[]): Promise<number> {
    const rows = await this.database.query(
      `UPDATE channel_request SET state = 'failed', reason = 'interrupted'
        WHERE accepted_by = $1 AND state = ANY($2)
       RETURNING request_id`,
      [this.config.instance, states],
    );
    return rows.length;
  }
}

/** The recorded decision about one request. */
export interface Effect extends Record<string, unknown> {
  request_id: string;
  decision: 'done' | 'rejected' | 'failed';
  reason: string | null;
  booking_id: string | null;
  /** How many times the effect was delivered. */
  deliveries: number;
}

export interface Applied {
  effect: Effect;
  /** False for a repeated delivery. */
  first: boolean;
  completionMs?: number | undefined;
}

/** Refused by a rule of the domain, as opposed to an error of processing. */
export class Rejection extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
