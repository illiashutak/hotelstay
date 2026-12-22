/** Checks of the running Compose stand (core profile). Started by `make verify`. */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Kafka, logLevel } from 'kafkajs';
import { Client } from 'pg';
import { WebSocket } from 'ws';

const NGINX = process.env['NGINX_URL'] ?? 'http://localhost:8080';
const INSTANCES = {
  'app-a': process.env['APP_A_URL'] ?? 'http://localhost:8001',
  'app-b': process.env['APP_B_URL'] ?? 'http://localhost:8002',
  compute: process.env['COMPUTE_URL'] ?? 'http://localhost:8000',
};
const DATABASE_URL = process.env['DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app';

interface Health {
  status: string;
  instance: string;
}

async function health(base: string): Promise<{ response: Response; body: Health }> {
  const response = await fetch(`${base}/health`);
  return { response, body: (await response.json()) as Health };
}

describe('core stand', () => {
  it.each(Object.entries(INSTANCES))('%s is alive under its own name', async (name, base) => {
    const { response, body } = await health(base);
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'ok', instance: name });
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  it('nginx balances requests over both api instances', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 10; i += 1) {
      const { response, body } = await health(NGINX);
      expect(response.headers.get('x-request-id')).toBeTruthy();
      seen.add(body.instance);
    }
    expect([...seen].sort()).toEqual(['app-a', 'app-b']);
  });

  it('nginx passes Problem Details through', async () => {
    const response = await fetch(`${NGINX}/v1/nope`);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
  });

  it('the migration runner has prepared the database', async () => {
    const client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const result = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('schema_migrations') IS NOT NULL AS exists",
      );
      expect(result.rows[0]?.exists).toBe(true);
    } finally {
      await client.end();
    }
  });
});

describe('booking through nginx', () => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  it('books, reads and cancels on the stand with its demo data', async () => {
    // logs in through one instance; the session works on both
    const login = await fetch(`${INSTANCES['app-a']}/v1/auth/login`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ login: 'guest1', password: 'guest1-pass' }),
    });
    const { access_token: token } = (await login.json()) as { access_token: string };
    headers['Authorization'] = `Bearer ${token}`;
    const post = (base: string) =>
      fetch(`${base}/v1/bookings`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': key },
        body: JSON.stringify({ room_type_id: 'rt-standard', check_in: '2027-06-01', nights: 2 }),
      });
    const key = randomUUID();
    const created = await post(NGINX);
    expect(created.status).toBe(201);
    // the other replica answers the repeat with the stored result
    const repeated = await post(INSTANCES['app-b']);
    expect(repeated.headers.get('location')).toBe(created.headers.get('location'));
    const url = `${NGINX}${created.headers.get('location')}`;

    const read = await fetch(url, { headers });
    expect(await read.json()).toMatchObject({ status: 'held' });

    const cancelled = await fetch(`${url}/cancel`, { method: 'POST', headers });
    expect(await cancelled.json()).toMatchObject({ status: 'cancelled' });
  });
});

describe('notifications on the stand', () => {
  const origin = process.env['CLIENT_ORIGIN'] ?? 'http://localhost:8081';
  const gateway = process.env['GATEWAY_B_URL'] ?? 'http://localhost:8092';

  it('reach two clients of a user through nginx and a gateway', async () => {
    const login = await fetch(`${NGINX}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'guest1', password: 'guest1-pass' }),
    });
    const { access_token: token } = (await login.json()) as { access_token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const post = async (path: string, body: object) => {
      const response = await fetch(`${NGINX}${path}`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        body: JSON.stringify(body),
      });
      return (await response.json()) as { id: string; ticket: string };
    };

    const listen = async (base: string) => {
      const { ticket } = await post('/v1/ws-tickets', {});
      const url = `${base.replace('http', 'ws')}/v1/ws?ticket=${ticket}`;
      const socket = new WebSocket(url, { origin });
      const bookings: string[] = [];
      socket.on('message', (data: Buffer) => {
        const frame = JSON.parse(data.toString()) as { payload: { booking_id: string } };
        bookings.push(frame.payload.booking_id);
      });
      await new Promise((resolve, reject) => {
        socket.on('open', resolve);
        socket.on('error', reject);
      });
      return { socket, bookings };
    };
    const clients = [await listen(NGINX), await listen(gateway)];

    // accepted or refused by the payment gateway, the guest is told either way
    const booking = await post('/v1/bookings', {
      room_type_id: 'rt-standard',
      check_in: '2027-06-01',
      nights: 1,
    });
    await post(`/v1/bookings/${booking.id}/prepayments`, {});
    const told = () => clients.every((each) => each.bookings.includes(booking.id));
    for (let attempt = 0; attempt < 300 && !told(); attempt += 1) {
      await sleep(100);
    }
    expect(told()).toBe(true);
    await post(`/v1/bookings/${booking.id}/cancel`, {});
    clients.forEach((each) => each.socket.close());
  }, 40_000);
});

describe('channel booking on compute', () => {
  const headers = {
    Authorization: `Bearer ${process.env['API_TOKEN'] ?? 'dev-token'}`,
    'Content-Type': 'application/json',
  };
  const base = INSTANCES.compute;

  it('accepts a request, confirms it and keeps the invariant', async () => {
    const accepted = await fetch(`${base}/v1/channel-bookings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        request_id: `stand-${randomUUID()}`,
        room_type_id: 'rt-standard',
        check_in: '2027-09-01',
        nights: 1,
      }),
    });
    expect(accepted.status).toBe(202);

    let state = 'queued';
    for (let attempt = 0; attempt < 100 && ['queued', 'processing'].includes(state); attempt += 1) {
      await sleep(100);
      const response = await fetch(`${base}${accepted.headers.get('location')}`, { headers });
      state = ((await response.json()) as { state: string }).state;
    }
    // rejected only when the stand was loaded until the night sold out
    expect(['done', 'rejected']).toContain(state);
    const resource = await fetch(`${base}/v1/room-night/rt-standard`, { headers });
    expect(await resource.json()).toMatchObject({ invariant_ok: true });
  });
});

describe('analytics on the stand', () => {
  const headers = { Authorization: `Bearer ${process.env['API_TOKEN'] ?? 'dev-token'}` };
  const get = async <T>(path: string) =>
    (await (await fetch(`${INSTANCES.compute}${path}`, { headers })).json()) as T;

  it('computes the report in Spark and it agrees with the reference', async () => {
    const started = await fetch(`${INSTANCES.compute}/v1/reports/main/refresh`, {
      method: 'POST',
      headers,
    });
    expect([202, 409]).toContain(started.status);
    type Rows = { job?: { state: string }; rows: Record<string, number | string>[] };
    let report = await get<Rows>('/v1/reports/main');
    for (let attempt = 0; attempt < 120 && report.job?.state === 'running'; attempt += 1) {
      await sleep(1000);
      report = await get<Rows>('/v1/reports/main');
    }
    expect(report.job?.state).toBe('done');

    const reference = await get<Rows>('/v1/reports/main/reference');
    // groups are compared by their keys, not by the order of the rows
    const byKey = (rows: Rows['rows']) =>
      Object.fromEntries(rows.map((row) => [`${row['hotel_id']} ${row['month']}`, row]));
    const published = byKey(report.rows);
    expect(Object.keys(published).length).toBe(reference.rows.length);
    for (const [key, expected] of Object.entries(byKey(reference.rows))) {
      for (const [name, value] of Object.entries(expected)) {
        if (typeof value === 'number') {
          expect(published[key]?.[name]).toBeCloseTo(value, 9);
        } else {
          expect(published[key]?.[name]).toBe(value);
        }
      }
    }
  }, 150_000);

  it('the streaming job finalizes the window of fresh events', async () => {
    const hotel = `h-stand-${randomUUID().slice(0, 8)}`;
    type Panel = { windows: { hotel_id: string; window_end: string; check_ins: number }[] };
    // the watermark of the stream never goes back: start after what earlier runs have closed,
    // and at first a day ago, so that events of the present are not late after this test
    const closed = (await get<Panel>('/v1/panel')).windows.map((w) => Date.parse(w.window_end));
    const dayAgo = Math.floor(Date.now() / 3_600_000 - 24) * 3_600_000;
    const hour = Math.max(dayAgo, ...closed.map((end) => end + 2 * 3_600_000));
    const event = (minutes: number) => ({
      event_id: randomUUID(),
      hotel_id: hotel,
      kind: 'check_in',
      event_time: new Date(hour + minutes * 60_000).toISOString(),
    });
    const producer = new Kafka({
      brokers: [process.env['TEST_KAFKA'] ?? 'localhost:9094'],
      logLevel: logLevel.NOTHING,
    }).producer();
    await producer.connect();
    const events = [event(1), event(2), event(90)];
    await producer.send({
      topic: process.env['STAY_TOPIC'] ?? 'stay-events',
      messages: events.map((each) => ({ key: hotel, value: JSON.stringify(each) })),
    });
    await producer.disconnect();

    let own: Panel['windows'] = [];
    for (let attempt = 0; attempt < 60 && own.length === 0; attempt += 1) {
      await sleep(1000);
      own = (await get<Panel>('/v1/panel')).windows.filter((each) => each.hotel_id === hotel);
    }
    expect(own.map((each) => each.check_ins)).toEqual([2]);
  }, 90_000);
});

/** The joint scenario of both courses (1.10): partner channel, allocator, the guest's client. */
describe('a partner booking reaches the guest', () => {
  const dpc = {
    Authorization: `Bearer ${process.env['API_TOKEN'] ?? 'dev-token'}`,
    'Content-Type': 'application/json',
  };

  it('is confirmed by DPC, given a room by the allocator and shown by the Web', async () => {
    const owner = (await (
      await fetch(`${INSTANCES.compute}/v1/coordinator`, { headers: dpc })
    ).json()) as { owner: string; generation: number };
    expect(['coordinator-a', 'coordinator-b']).toContain(owner.owner);

    const login = await fetch(`${NGINX}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'guest1', password: 'guest1-pass' }),
    });
    const { access_token: token } = (await login.json()) as { access_token: string };
    const guest = { Authorization: `Bearer ${token}` };
    const head = (await (
      await fetch(`${NGINX}/v1/me/notifications/head`, { headers: guest })
    ).json()) as { position: number };

    const accepted = await fetch(`${INSTANCES.compute}/v1/channel-bookings`, {
      method: 'POST',
      headers: dpc,
      body: JSON.stringify({
        request_id: `joint-${randomUUID()}`,
        room_type_id: 'rt-standard',
        check_in: '2027-10-01',
        nights: 2,
        guest_id: 'u-guest1',
      }),
    });
    expect(accepted.status).toBe(202);

    type Feed = { items: { kind: string; payload: { booking_id: string; room_no: number } }[] };
    let bookingId: string | null = null;
    let room: Feed['items'][number] | undefined;
    for (let attempt = 0; attempt < 200 && !room; attempt += 1) {
      await sleep(100);
      const request = (await (
        await fetch(`${INSTANCES.compute}${accepted.headers.get('location')}`, { headers: dpc })
      ).json()) as { booking_id: string | null };
      bookingId = request.booking_id;
      const feed = (await (
        await fetch(`${NGINX}/v1/me/notifications?after=${head.position}`, { headers: guest })
      ).json()) as Feed;
      room = feed.items.find(
        (each) => each.kind === 'room.ready' && each.payload.booking_id === bookingId,
      );
    }
    expect(room?.payload.room_no).toBeGreaterThan(0);
    const check = await fetch(`${INSTANCES.compute}/v1/history/check`, { headers: dpc });
    expect(await check.json()).toMatchObject({ ok: true });
  }, 40_000);
});
