import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { User } from '../accounts/current-user';
import { InventoryError, releaseStays, reserveNights } from '../inventory/inventory';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database, type Queryable } from '../platform/database';
import { flagEnabled, SERVICE_PACKAGES } from '../platform/feature-flag';
import { Faults } from '../platform/faults';
import { JsonLogger } from '../platform/json-logger';
import { appendEvent } from '../platform/outbox';
import { problem } from '../platform/problem';
import { type Booking, BOOKING_COLUMNS, type BookingRow, toBooking } from './booking';
import type { CreateBooking } from './booking-input';
import { decodeCursor, encodeCursor, UUID } from './cursor';
import { expireHolds } from './expire-holds';
import { fingerprint, runIdempotent } from './idempotency';

export interface BookingPage {
  items: Booking[];
  next_cursor: string | null;
}

@Injectable()
export class BookingsService {
  constructor(
    private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly faults: Faults,
    private readonly logger: JsonLogger,
  ) {}

  /**
   * Books every night or none; resolves only after the transaction is committed. A repeat with
   * the same key returns the first outcome without touching the nights again.
   */
  async create(user: User, input: CreateBooking, key: string): Promise<Booking> {
    await expireHolds(this.database, input.roomTypeId);
    const result = await runIdempotent(
      this.database,
      {
        userId: user.id,
        operation: 'createBooking',
        key,
        fingerprint: fingerprint([
          input.roomTypeId,
          input.checkIn,
          input.nights,
          input.guestName ?? null,
          // absent when empty: a key stored by the previous version keeps its fingerprint
          ...(input.packageIds.length > 0 ? [input.packageIds] : []),
        ]),
        ttlSeconds: this.config.idempotencyTtlSeconds,
      },
      async (client) => ({ status: 201, body: await this.book(client, user, input) }),
    );
    if (result.status !== 201) {
      throw problem(result.status, (result.body as { detail: string }).detail);
    }
    if (result.replayed) {
      this.logger.info('idempotent replay', { operation: 'createBooking' });
    } else {
      this.faults.hit('after_commit_before_response');
    }
    return result.body as Booking;
  }

  private async book(client: PoolClient, user: User, input: CreateBooking): Promise<Booking> {
    const found = await client.query<{ hotel_id: string; currency: string; today: string }>(
      `SELECT h.id AS hotel_id, h.currency, (now() AT TIME ZONE h.tz)::date AS today
         FROM room_type t JOIN hotel h ON h.id = t.hotel_id WHERE t.id = $1`,
      [input.roomTypeId],
    );
    const [roomType] = found.rows;
    if (!roomType) {
      throw problem(404, 'no such room type');
    }
    if (input.checkIn < roomType.today) {
      throw problem(422, `check_in is in the past: the hotel is already at ${roomType.today}`);
    }
    const packages = await this.packages(client, roomType.hotel_id, input);
    const servicesMinor = packages.reduce((sum, each) => sum + each.amountMinor, 0n);
    try {
      const price = await reserveNights(client, input.roomTypeId, input);
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO booking (user_id, room_type_id, check_in, nights, guest_name, total_minor,
                              prepayment_minor, currency, status, expires_at, services_minor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'held', now() + make_interval(secs => $9), $10)
         RETURNING id`,
        [
          user.id,
          input.roomTypeId,
          input.checkIn,
          input.nights,
          input.guestName ?? user.name,
          price.totalMinor + servicesMinor,
          price.firstNightMinor,
          roomType.currency,
          this.config.holdTtlSeconds,
          servicesMinor,
        ],
      );
      const [id] = rows.map((row) => row.id);
      for (const each of packages) {
        await client.query(
          'INSERT INTO booking_package (booking_id, package_id, amount_minor) VALUES ($1, $2, $3)',
          [id, each.id, each.amountMinor],
        );
      }
      await appendEvent(client, { type: 'booking.created', entityId: id!, entityVersion: 1 });
      return toBooking(await this.row(client, user, id!));
    } catch (error) {
      if (error instanceof InventoryError) {
        throw error.reason === 'sold_out'
          ? problem(409, 'no free room of this type on at least one of the nights')
          : problem(422, 'these dates are not on sale');
      }
      throw error;
    }
  }

  /** The chosen packages of the hotel with their price for the whole stay. */
  private async packages(client: PoolClient, hotelId: string, input: CreateBooking) {
    if (input.packageIds.length === 0) {
      return [];
    }
    if (!(await flagEnabled(client, SERVICE_PACKAGES))) {
      throw problem(422, 'service packages are not offered');
    }
    const { rows } = await client.query<{ id: string; price_minor: bigint; per_night: boolean }>(
      `SELECT id, price_minor, per_night FROM service_package
        WHERE hotel_id = $1 AND id = ANY($2)`,
      [hotelId, input.packageIds],
    );
    if (rows.length !== input.packageIds.length) {
      throw problem(422, 'the hotel has no such package');
    }
    return rows.map((row) => ({
      id: row.id,
      amountMinor: row.price_minor * (row.per_night ? BigInt(input.nights) : 1n),
    }));
  }

  async get(user: User, id: string): Promise<Booking> {
    return this.database.transaction(async (client) => toBooking(await this.row(client, user, id)));
  }

  /** The user's bookings from the newest, by the pair (created_at, id). */
  async list(user: User, cursor: string | undefined, limit: number): Promise<BookingPage> {
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    const rows = await this.database.query<BookingRow>(
      `SELECT ${BOOKING_COLUMNS}
         FROM booking b JOIN room_type t ON t.id = b.room_type_id
        WHERE b.user_id = $1
          ${after ? 'AND (b.created_at, b.id) < ($3::timestamptz, $4::uuid)' : ''}
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT $2`,
      [user.id, limit + 1, ...(after ? [after.createdAt, after.id] : [])],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toBooking),
      next_cursor:
        rows.length > limit && last
          ? encodeCursor({ createdAt: last.cursor_time, id: last.id })
          : null,
    };
  }

  /** Changes the name of the guest of a live booking. */
  async rename(user: User, id: string, guestName: string): Promise<Booking> {
    return this.database.transaction(async (client) => {
      const booking = await this.row(client, user, id, 'FOR UPDATE OF b');
      if (booking.status === 'cancelled' || booking.status === 'expired') {
        throw problem(409, `the booking is ${booking.status}`);
      }
      await client.query(
        'UPDATE booking SET guest_name = $2, version = version + 1 WHERE id = $1',
        [id, guestName],
      );
      return toBooking(await this.row(client, user, id));
    });
  }

  /** Cancelling twice gives the same state and returns the nights once. */
  async cancel(user: User, id: string): Promise<Booking> {
    const roomTypeId = (await this.get(user, id)).room_type_id;
    // ends this hold first if its time has run out
    await expireHolds(this.database, roomTypeId);
    return this.database.transaction(async (client) => {
      const booking = await this.row(client, user, id, 'FOR UPDATE OF b');
      if (booking.status === 'cancelled') {
        return toBooking(booking);
      }
      if (booking.status === 'expired') {
        throw problem(409, 'the booking has expired');
      }
      await client.query(
        `UPDATE booking SET status = 'cancelled', version = version + 1 WHERE id = $1`,
        [id],
      );
      await releaseStays(client, roomTypeId, [
        { checkIn: booking.check_in, nights: booking.nights },
      ]);
      await appendEvent(client, {
        type: 'booking.cancelled',
        entityId: id,
        entityVersion: booking.version + 1,
      });
      return toBooking(await this.row(client, user, id));
    });
  }

  /** A booking of this user; a foreign one is reported exactly like a missing one. */
  private async row(
    client: Queryable,
    user: User,
    id: string,
    lock: '' | 'FOR UPDATE OF b' = '',
  ): Promise<BookingRow> {
    const rows = UUID.test(id)
      ? (
          await client.query<BookingRow>(
            `SELECT ${BOOKING_COLUMNS}
               FROM booking b JOIN room_type t ON t.id = b.room_type_id
              WHERE b.id = $1 AND b.user_id = $2 ${lock}`,
            [id, user.id],
          )
        ).rows
      : [];
    const [booking] = rows;
    if (!booking) {
      throw problem(404, 'no such booking');
    }
    return booking;
  }
}
