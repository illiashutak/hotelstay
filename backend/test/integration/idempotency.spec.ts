import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from 'pg';
import request from 'supertest';
import { IdempotencyCleanup } from '../../src/bookings/idempotency-cleanup';
import { startApi, startApp, type TestApi } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

interface Booking {
  id: string;
  total_minor: number;
}

const GUEST = 'u-guest1';

describe('Idempotency-Key of POST /v1/bookings', () => {
  let api: TestApi;
  let contract: Contract;

  beforeAll(async () => {
    api = await startApi();
    contract = loadContract('web.openapi.yaml');
  });

  afterAll(async () => {
    await api.close();
  });

  const stay = (room: string, nights = 2) => ({
    room_type_id: room,
    check_in: '2027-06-01',
    nights,
  });
  const book = (body: object | string, key: string | undefined, user = GUEST, app = api.app) => {
    const pending = request(app.getHttpServer())
      .post('/v1/bookings')
      .set('X-User-Id', user)
      .set('Content-Type', 'application/json');
    return (key === undefined ? pending : pending.set('Idempotency-Key', key)).send(body);
  };
  const bookings = async (room: string) =>
    (
      await api.db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM booking WHERE room_type_id = $1',
        [room],
      )
    ).rows[0]?.count;

  it.each([undefined, 'short', 'x'.repeat(129), 'has a space'])(
    'answers 400 to the key %s',
    async (key) => {
      const room = await api.roomType(1);
      contract.check('createBooking', await book(stay(room), key).expect(400));
      expect(await bookings(room)).toBe(0);
    },
  );

  it('repeats the first answer and changes nothing, whatever the order of the fields', async () => {
    const room = await api.roomType(3);
    const key = randomUUID();
    const first = await book(stay(room), key).expect(201);
    const reordered = `{"nights":2,"check_in":"2027-06-01","room_type_id":"${room}"}`;
    const second = await book(reordered, key).expect(201);
    contract.check('createBooking', second);
    expect(second.body).toEqual(first.body);
    expect(second.headers['location']).toBe(first.headers['location']);
    expect(await api.available(room, '2027-06-01', 2)).toEqual([2, 2]);
    expect(await bookings(room)).toBe(1);
  });

  it('answers 422 to the same key with another body', async () => {
    const room = await api.roomType(3);
    const key = randomUUID();
    await book(stay(room), key).expect(201);
    contract.check('createBooking', await book(stay(room, 3), key).expect(422));
    await book({ ...stay(room), guest_name: 'Інший гість' }, key).expect(422);
    expect(await bookings(room)).toBe(1);
  });

  it('keeps the keys of different users apart', async () => {
    const room = await api.roomType(3);
    const key = randomUUID();
    const first = await book(stay(room), key).expect(201);
    const other = await book(stay(room), key, 'u-guest2').expect(201);
    expect((other.body as Booking).id).not.toBe((first.body as Booking).id);
  });

  it('remembers a refusal, though the room is free again', async () => {
    const room = await api.roomType(1);
    const holder = await book(stay(room), randomUUID()).expect(201);
    const key = randomUUID();
    const refused = await book(stay(room), key).expect(409);
    await request(api.server())
      .post(`/v1/bookings/${(holder.body as Booking).id}/cancel`)
      .set('X-User-Id', GUEST)
      .expect(200);

    const repeated = await book(stay(room), key).expect(409);
    contract.check('createBooking', repeated);
    expect((repeated.body as { detail: string }).detail).toBe(
      (refused.body as { detail: string }).detail,
    );
    expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    await book(stay(room), randomUUID()).expect(201);
  });

  it('answers 409 with Retry-After while the key is being processed', async () => {
    const room = await api.roomType(1);
    const key = randomUUID();
    const blocker = new Client({ connectionString: TEST_DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM room_night WHERE room_type_id = $1 FOR UPDATE', [room]);
      const first = book(stay(room), key).then((response) => response);
      // the first request now holds its key and waits for the nights
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const { rowCount } = await api.db.query(
          `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted`,
        );
        if (rowCount) {
          break;
        }
        await sleep(10);
      }
      const second = await book(stay(room), key).expect(409);
      contract.check('createBooking', second);
      expect(second.headers['retry-after']).toBe('1');
      await blocker.query('COMMIT');
      expect((await first).status).toBe(201);
    } finally {
      await blocker.end();
    }
    await book(stay(room), key).expect(201);
    expect(await bookings(room)).toBe(1);
  });

  it('books once when many requests carry one key at the same time', async () => {
    const room = await api.roomType(5);
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 12 }, () => book(stay(room), key)));
    const created = responses.filter((response) => response.status === 201);
    expect(created.length).toBeGreaterThan(0);
    expect(new Set(created.map((response) => (response.body as Booking).id)).size).toBe(1);
    expect(responses.every((response) => [201, 409].includes(response.status))).toBe(true);
    expect(await bookings(room)).toBe(1);
    expect(await api.available(room, '2027-06-01', 2)).toEqual([4, 4]);
  });

  it('forgets a key whose transaction failed, so the repeat does the work', async () => {
    const room = await api.roomType(1);
    const key = randomUUID();
    await api.db.query(`
      CREATE FUNCTION refuse_booking() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON booking
        FOR EACH ROW EXECUTE FUNCTION refuse_booking()`);
    try {
      await book(stay(room), key).expect(500);
    } finally {
      await api.db.query('DROP TRIGGER refuse ON booking; DROP FUNCTION refuse_booking()');
    }
    expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    await book(stay(room), key).expect(201);
  });

  it('treats an expired key as new and removes expired keys in portions', async () => {
    const room = await api.roomType(5);
    const key = randomUUID();
    const first = await book(stay(room), key).expect(201);
    await api.db.query(`UPDATE idempotency_key SET expires_at = now() WHERE key = $1`, [key]);
    const second = await book(stay(room), key).expect(201);
    expect((second.body as Booking).id).not.toBe((first.body as Booking).id);

    await api.db.query(
      `INSERT INTO idempotency_key
         (user_id, operation, key, fingerprint, state, expires_at)
       SELECT 'u-guest1', 'old', n::text, '-', 'processing', now() - interval '1 second'
         FROM generate_series(1, 2500) AS n`,
    );
    const removed = await api.app.get(IdempotencyCleanup).removeExpired(1000);
    expect(removed).toBeGreaterThanOrEqual(2500);
    const { rows } = await api.db.query<{ expired: number; live: number }>(
      `SELECT count(*) FILTER (WHERE expires_at <= now())::int AS expired,
              count(*) FILTER (WHERE key = $1)::int AS live
         FROM idempotency_key`,
      [key],
    );
    expect(rows[0]).toEqual({ expired: 0, live: 1 });
  });

  describe('after_commit_before_response', () => {
    let faulty: NestExpressApplication;
    let dir: string;

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'faults-'));
      faulty = await startApp({ ROLE: 'api', FAULTS: 'on', FAULT_DIR: dir });
    });

    afterAll(async () => {
      await faulty.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('stops the process once, after the commit; the repeat gets the result', async () => {
      // the process of the test must survive: only the call is recorded
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      try {
        const flag = join(dir, 'after_commit_before_response');
        writeFileSync(flag, '');
        const room = await api.roomType(2);
        const key = randomUUID();
        const first = await book(stay(room), key, GUEST, faulty).expect(201);
        expect(exit).toHaveBeenCalledWith(1);
        expect(existsSync(flag)).toBe(false);
        expect(await bookings(room)).toBe(1);

        writeFileSync(flag, '');
        // a repeat does nothing new, so it does not reach the place of the failure
        const second = await book(stay(room), key, GUEST, faulty).expect(201);
        expect(second.body).toEqual(first.body);
        expect(exit).toHaveBeenCalledTimes(1);
        expect(existsSync(flag)).toBe(true);
      } finally {
        exit.mockRestore();
      }
    });
  });
});
