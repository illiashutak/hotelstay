/** SQL of the partner channel: the accepted requests and their confirmation. */
import { Inject, Injectable } from '@nestjs/common';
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
         (request_id, room_type_id, check_in, nights, accepted_by, received_ns)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (request_id) DO NOTHING
       RETURNING request_id`,
      [
        input.requestId,
        input.roomTypeId,
        input.checkIn,
        input.nights,
        this.config.instance,
        receivedNs,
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
   * The critical section: takes the nights, records the booking and ends the request in one
   * transaction. Returns the time of completion.
   */
  async confirm(input: ChannelBookingInput): Promise<bigint> {
    const [roomType] = await this.database.query<{ currency: string; today: string }>(
      `SELECT h.currency, (now() AT TIME ZONE h.tz)::date AS today
         FROM room_type t JOIN hotel h ON h.id = t.hotel_id WHERE t.id = $1`,
      [input.roomTypeId],
    );
    if (!roomType) {
      throw new Rejection('unknown_room_type');
    }
    if (input.checkIn < roomType.today) {
      throw new Rejection('past_date');
    }
    const reserve = this.config.resourceMode === 'unsafe' ? reserveNightsUnsafe : reserveNights;
    try {
      return await this.database.transaction(async (client) => {
        const price = await reserve(client, input.roomTypeId, input);
        await client.query(
          `INSERT INTO channel_booking
             (request_id, room_type_id, check_in, nights, total_minor, currency)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            input.requestId,
            input.roomTypeId,
            input.checkIn,
            input.nights,
            price.totalMinor,
            roomType.currency,
          ],
        );
        const finished = monotonicNs();
        await client.query(
          `UPDATE channel_request SET state = 'done', finished_ns = $2 WHERE request_id = $1`,
          [input.requestId, finished],
        );
        return finished;
      });
    } catch (error) {
      throw error instanceof InventoryError ? new Rejection(error.reason) : error;
    }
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

  /** The queue lives in memory: what this instance had accepted before a restart is lost. */
  async failInterrupted(): Promise<number> {
    const rows = await this.database.query(
      `UPDATE channel_request SET state = 'failed', reason = 'interrupted'
        WHERE accepted_by = $1 AND state IN ('queued', 'processing')
       RETURNING request_id`,
      [this.config.instance],
    );
    return rows.length;
  }
}

/** Refused by a rule of the domain, as opposed to an error of processing. */
export class Rejection extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
