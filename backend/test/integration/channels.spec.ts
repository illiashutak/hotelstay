import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from 'pg';
import request from 'supertest';
import { startApp } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

interface ChannelBooking {
  state: string;
  reason: string | null;
  booking_id: string | null;
  marks: Record<'received' | 'started' | 'finished' | 'delivered', string | null>;
  timings_ms: Record<string, number | null>;
}

interface RoomNight {
  invariant_ok: boolean;
  rooms: number;
  nights: { night: string; available: number; booked: number }[];
}

const TOKEN = 'test-token';
const FINAL = ['done', 'rejected', 'failed'];

describe('partner channel bookings on PostgreSQL', () => {
  let app: NestExpressApplication;
  let db: Client;
  let contract: Contract;

  const start = (env: Record<string, string> = {}) =>
    startApp({
      ROLE: 'compute',
      API_TOKEN: TOKEN,
      SLOW_CALL_MIN_MS: '1',
      SLOW_CALL_MAX_MS: '5',
      ...env,
    });

  beforeAll(async () => {
    db = new Client({ connectionString: TEST_DATABASE_URL });
    await db.connect();
    contract = loadContract('dpc.openapi.yaml');
    app = await start();
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  const http = (target = app) => request(target.getHttpServer());
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const post = (body: object | string, target = app) =>
    http(target)
      .post('/v1/channel-bookings')
      .set(auth)
      .set('Content-Type', 'application/json')
      .send(body);
  const get = (id: string, target = app) =>
    http(target).get(`/v1/channel-bookings/${id}`).set(auth);
  const body = (room: string, nights = 1) => ({
    request_id: `ch-${randomUUID()}`,
    room_type_id: room,
    check_in: '2027-06-01',
    nights,
  });
  const state = async (room: string, target = app) =>
    (await http(target).get(`/v1/room-night/${room}`).set(auth).expect(200)).body as RoomNight;

  async function roomType(rooms: number): Promise<string> {
    const id = `rt-${randomUUID()}`;
    await db.query(
      `INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ($1, 'h-kyiv', $1, $2)`,
      [id, rooms],
    );
    await db.query(
      `INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT $1, night::date, $2, $2, 1000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-10', '1 day') AS night`,
      [id, rooms],
    );
    return id;
  }

  /** Waits without reading the result, so the delivery mark is not set by waiting. */
  async function finished(ids: string[]): Promise<void> {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const { rows } = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM channel_request
          WHERE request_id = ANY($1) AND state = ANY($2)`,
        [ids, FINAL],
      );
      if (rows[0]?.count === ids.length) {
        return;
      }
      await sleep(20);
    }
    throw new Error('requests did not reach a final state');
  }

  const submit = async (requests: ReturnType<typeof body>[], target = app) => {
    await Promise.all(requests.map((item) => post(item, target).expect(202)));
    await finished(requests.map((item) => item.request_id));
  };

  it('answers 202 before processing and confirms the booking afterwards', async () => {
    const slow = await start({
      SLOW_CALL_MIN_MS: '300',
      SLOW_CALL_MAX_MS: '300',
      INSTANCE: 'slow',
    });
    try {
      const room = await roomType(2);
      const input = body(room, 3);
      const accepted = await post(input, slow).expect(202);
      contract.check('createChannelBooking', accepted);
      expect(accepted.body).toMatchObject({ state: 'queued', booking_id: null });
      expect(accepted.headers['location']).toBe(`/v1/channel-bookings/${input.request_id}`);

      const early = await get(input.request_id, slow).expect(200);
      contract.check('getChannelBooking', early);
      expect(['queued', 'processing']).toContain((early.body as ChannelBooking).state);
      expect((early.body as ChannelBooking).marks.delivered).toBeNull();

      await finished([input.request_id]);
      const done = await get(input.request_id, slow).expect(200);
      contract.check('getChannelBooking', done);
      const result = done.body as ChannelBooking;
      expect(result).toMatchObject({ state: 'done', reason: null });
      expect(result.booking_id).toEqual(expect.any(String));

      const marks = [
        result.marks.received,
        result.marks.started,
        result.marks.finished,
        result.marks.delivered,
      ].map((value) => BigInt(value ?? -1));
      expect([...marks].sort((a, b) => Number(a - b))).toEqual(marks);
      expect(result.timings_ms['processing']).toBeGreaterThanOrEqual(300);
      // only the first reading of the final state is recorded
      const again = await get(input.request_id, slow).expect(200);
      expect((again.body as ChannelBooking).marks.delivered).toBe(result.marks.delivered);

      const resource = await http(slow).get(`/v1/room-night/${room}`).set(auth).expect(200);
      contract.check('getRoomNight', resource);
      expect(resource.body).toMatchObject({
        invariant_ok: true,
        nights: [
          { night: '2027-06-01', available: 1, booked: 1 },
          { night: '2027-06-02', available: 1, booked: 1 },
          { night: '2027-06-03', available: 1, booked: 1 },
        ],
      });
    } finally {
      await slow.close();
    }
  });

  it('rejects by the rules of the domain and fails nothing else', async () => {
    const room = await roomType(1);
    const sold = body(room);
    await submit([sold]);
    const cases = {
      sold_out: body(room),
      unknown_room_type: body('rt-missing'),
      past_date: { ...body(room), check_in: '2020-01-01' },
      not_on_sale: { ...body(room), check_in: '2027-07-01' },
    };
    await submit(Object.values(cases));
    for (const [reason, input] of Object.entries(cases)) {
      const response = await get(input.request_id).expect(200);
      expect(response.body).toMatchObject({ state: 'rejected', reason, booking_id: null });
    }
    expect((await state(room)).invariant_ok).toBe(true);
  });

  it('ends a request as failed when processing breaks', async () => {
    const room = await roomType(1);
    await db.query(`
      CREATE FUNCTION refuse_confirmation() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON channel_booking
        FOR EACH ROW EXECUTE FUNCTION refuse_confirmation()`);
    const input = body(room);
    try {
      await submit([input]);
    } finally {
      await db.query('DROP TRIGGER refuse ON channel_booking; DROP FUNCTION refuse_confirmation()');
    }
    expect((await get(input.request_id)).body).toMatchObject({
      state: 'failed',
      reason: 'processing_error',
    });
    expect(await state(room)).toMatchObject({ invariant_ok: true, nights: [] });
  });

  it('keeps the invariant when workers compete for the same nights', async () => {
    const room = await roomType(5);
    await submit(Array.from({ length: 30 }, () => body(room, 3)));
    const resource = await state(room);
    expect(resource.invariant_ok).toBe(true);
    expect(resource.nights.map((night) => night.booked)).toEqual([5, 5, 5]);
  });

  it('loses updates without synchronisation (RESOURCE_MODE=unsafe)', async () => {
    const unsafe = await start({ RESOURCE_MODE: 'unsafe', INSTANCE: 'unsafe' });
    try {
      const room = await roomType(5);
      await submit(
        Array.from({ length: 30 }, () => body(room)),
        unsafe,
      );
      const resource = await state(room, unsafe);
      expect(resource.invariant_ok).toBe(false);
      expect(resource.nights[0]?.booked).toBeGreaterThan(5);
    } finally {
      await unsafe.close();
    }
  });

  it('answers 429 with Retry-After when the queue is full and finishes what it accepted', async () => {
    const small = await start({
      QUEUE_CAPACITY: '2',
      WORKERS: '1',
      SLOW_CALL_MIN_MS: '100',
      SLOW_CALL_MAX_MS: '100',
      INSTANCE: 'small',
    });
    try {
      const room = await roomType(100);
      const requests = Array.from({ length: 10 }, () => body(room));
      const responses = await Promise.all(requests.map((item) => post(item, small)));
      const accepted = requests.filter((_, i) => responses[i]?.status === 202);
      const refused = responses.filter((response) => response.status === 429);
      // one may be with the worker and two may wait
      expect(accepted.length).toBeGreaterThanOrEqual(2);
      expect(accepted.length).toBeLessThanOrEqual(3);
      expect(refused.length).toBe(10 - accepted.length);
      contract.check('createChannelBooking', refused[0]!);
      expect(refused[0]?.headers['retry-after']).toBe('1');

      await finished(accepted.map((item) => item.request_id));
      expect((await state(room, small)).nights[0]?.booked).toBe(accepted.length);
      const refusedId = requests[responses.findIndex((r) => r.status === 429)]!.request_id;
      await get(refusedId, small).expect(404);

      const metrics = await http(small).get('/metrics').expect(200);
      contract.check('getMetrics', metrics);
      expect(metrics.body).toMatchObject({
        queue_length: 0,
        in_flight: 0,
        rejected: refused.length,
      });
      const text = await http(small).get('/metrics/prom').expect(200);
      contract.check('getMetricsPrometheus', {
        status: 200,
        type: 'text/plain',
        text: JSON.stringify(text.text),
      });
      expect(text.text).toContain(`rejected ${refused.length}`);
    } finally {
      await small.close();
    }
  });

  it('accepts a request_id once', async () => {
    const room = await roomType(5);
    const input = body(room);
    const responses = await Promise.all(Array.from({ length: 5 }, () => post(input)));
    expect(responses.map((r) => r.status).sort()).toEqual([202, 409, 409, 409, 409]);
    contract.check(
      'createChannelBooking',
      responses.find((r) => r.status === 409)!,
    );
    await finished([input.request_id]);
    expect((await state(room)).nights[0]?.booked).toBe(1);
  });

  it('checks the token and the body', async () => {
    for (const header of [undefined, 'Bearer wrong', TOKEN]) {
      const pending = http().post('/v1/channel-bookings').send(body('rt-standard'));
      const response = await (header ? pending.set('Authorization', header) : pending).expect(401);
      contract.check('createChannelBooking', response);
      expect(response.headers['www-authenticate']).toBe('Bearer');
    }
    await http().get('/v1/room-night/rt-standard').expect(401);
    for (const change of [{ request_id: 'a b' }, { nights: 0 }, { channel: 'x' }]) {
      contract.check(
        'createChannelBooking',
        await post({ ...body('rt-standard'), ...change }).expect(422),
      );
    }
    contract.check('createChannelBooking', await post('{').expect(400));
    contract.check('getChannelBooking', await get('unknown').expect(404));
    contract.check('getRoomNight', await http().get('/v1/room-night/none').set(auth).expect(404));
  });

  it('fails on start what this instance left unfinished, and only that', async () => {
    await db.query(
      `INSERT INTO channel_request
         (request_id, room_type_id, check_in, nights, state, accepted_by, received_ns)
       VALUES ('left-mine', 'rt-standard', '2027-06-01', 1, 'processing', 'restarted', 1),
              ('left-other', 'rt-standard', '2027-06-01', 1, 'queued', 'elsewhere', 1)`,
    );
    const restarted = await start({ INSTANCE: 'restarted' });
    await restarted.close();
    const { rows } = await db.query(
      `SELECT request_id, state, reason FROM channel_request
        WHERE request_id LIKE 'left-%' ORDER BY request_id`,
    );
    expect(rows).toEqual([
      { request_id: 'left-mine', state: 'failed', reason: 'interrupted' },
      { request_id: 'left-other', state: 'queued', reason: null },
    ]);
  });

  it('has checked a response of every operation of the contract', () => {
    // the calculation routes are checked by forecast.spec.ts, the receiver by tasks.spec.ts,
    // the report and the panel by analytics.spec.ts
    expect(contract.uncovered().sort()).toEqual(
      [
        ...['applyChannelEffect', 'getCompute', 'getHealth', 'getReady', 'startCompute'],
        ...['refreshReport', 'getReport', 'getReportReference', 'getPanel', 'getPanelBatch'],
        // and the room allocator by allocation.spec.ts
        ...['getCoordinator', 'getHistory', 'checkHistory', 'registerGeneration'],
        ...['getAllocationSnapshot', 'assignRoom'],
      ].sort(),
    );
  });
});
