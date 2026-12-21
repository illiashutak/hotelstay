/** Lab 3 on the real broker of the stand: compute, executor nodes and the effect receiver. */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type Admin, Kafka, logLevel, Partitioners, type Producer } from 'kafkajs';
import { Client } from 'pg';
import request from 'supertest';
import { startApp } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

const BROKER = process.env['TEST_KAFKA'] ?? 'localhost:9094';
const TOKEN = 'test-token';
const auth = { Authorization: `Bearer ${TOKEN}` };
const LIMIT = 3;

jest.setTimeout(60_000);

describe('channel bookings executed by tasks', () => {
  // a topic and a group of this run only, so nothing left in the broker takes part
  const run = randomUUID().slice(0, 8);
  const topic = `test-tasks-${run}`;
  let admin: Admin;
  let producer: Producer;
  let db: Client;
  let contract: Contract;
  let compute: NestExpressApplication;
  let executor: NestExpressApplication | undefined;

  const computeEnv = {
    ROLE: 'compute',
    API_TOKEN: TOKEN,
    EXECUTION: 'tasks',
    KAFKA_BOOTSTRAP: BROKER,
    TASKS_TOPIC: topic,
    IN_FLIGHT_LIMIT: String(LIMIT),
    INSTANCE: `tasks-${run}`,
  };

  beforeAll(async () => {
    const kafka = new Kafka({ brokers: [BROKER], logLevel: logLevel.NOTHING });
    admin = kafka.admin();
    await admin.connect();
    await admin.createTopics({ topics: [{ topic, numPartitions: 3 }], waitForLeaders: true });
    producer = kafka.producer({ createPartitioner: Partitioners.DefaultPartitioner });
    await producer.connect();
    db = new Client({ connectionString: TEST_DATABASE_URL });
    await db.connect();
    contract = loadContract('dpc.openapi.yaml');
    compute = await startApp(computeEnv);
  });

  afterAll(async () => {
    await executor?.close();
    await compute.close();
    await producer.disconnect();
    await admin.deleteTopics({ topics: [topic] });
    await admin.disconnect();
    await db.end();
  });

  const http = () => request(compute.getHttpServer());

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

  async function submit(room: string): Promise<string> {
    const requestId = `ch-${randomUUID()}`;
    await http()
      .post('/v1/channel-bookings')
      .set(auth)
      .send({ request_id: requestId, room_type_id: room, check_in: '2027-06-01', nights: 2 })
      .expect(202);
    return requestId;
  }

  const startExecutor = () => {
    const { port } = compute.getHttpServer().address() as AddressInfo;
    return startApp({
      ROLE: 'executor',
      API_TOKEN: TOKEN,
      KAFKA_BOOTSTRAP: BROKER,
      TASKS_TOPIC: topic,
      EXECUTORS_GROUP: `executors-${run}`,
      COMPUTE_URL: `http://127.0.0.1:${port}`,
      SLOW_CALL_MIN_MS: '1',
      SLOW_CALL_MAX_MS: '5',
    });
  };

  async function until(condition: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      if (await condition()) {
        return;
      }
      await sleep(20);
    }
    throw new Error('the condition did not become true');
  }

  const finalStates = async (ids: string[]) => {
    const { rows } = await db.query<{ state: string; count: number }>(
      `SELECT state, count(*)::int AS count FROM channel_request
        WHERE request_id = ANY($1) AND state IN ('done', 'rejected', 'failed') GROUP BY state`,
      [ids],
    );
    return Object.fromEntries(rows.map((row) => [row.state, row.count]));
  };
  const count = (states: Record<string, number>) =>
    Object.values(states).reduce((total, value) => total + value, 0);

  const effect = async (requestId: string) =>
    (
      await db.query<{ decision: string; deliveries: number }>(
        'SELECT decision, deliveries FROM channel_effect WHERE request_id = $1',
        [requestId],
      )
    ).rows[0];

  const bookings = async (requestId: string) =>
    (
      await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM channel_booking WHERE request_id = $1',
        [requestId],
      )
    ).rows[0]?.count;

  const metrics = async () =>
    (await http().get('/metrics').expect(200)).body as Record<string, number>;

  const published = async () =>
    (await admin.fetchTopicOffsets(topic)).reduce((total, p) => total + Number(p.offset), 0);

  let room: string;
  let waiting: string[];

  it('submits no more than IN_FLIGHT_LIMIT tasks while nothing finishes them', async () => {
    room = await roomType(100);
    waiting = [];
    for (let i = 0; i < 10; i += 1) {
      waiting.push(await submit(room));
    }
    await until(async () => (await published()) === LIMIT);
    await sleep(200);
    expect(await published()).toBe(LIMIT);
    expect(await metrics()).toMatchObject({
      in_flight: LIMIT,
      queue_length: 10 - LIMIT,
      tasks_submitted: LIMIT,
    });
  });

  it('keeps the unfinished tasks and fails only the queued requests on a restart', async () => {
    await compute.close();
    compute = await startApp(computeEnv);
    expect(await finalStates(waiting)).toEqual({ failed: 10 - LIMIT });
    expect(await metrics()).toMatchObject({ in_flight: LIMIT });
  });

  it('lets an executor apply the effects and frees the places', async () => {
    executor = await startExecutor();
    await until(async () => count(await finalStates(waiting)) === 10);
    expect(await finalStates(waiting)).toEqual({ done: LIMIT, failed: 10 - LIMIT });
    await until(async () => (await metrics())['in_flight'] === 0);

    // more than the limit: the queue drains as places become free
    const more: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      more.push(await submit(room));
    }
    await until(async () => count(await finalStates(more)) === 8);
    expect(await finalStates(more)).toEqual({ done: 8 });
    const state = await http().get(`/v1/room-night/${room}`).set(auth).expect(200);
    expect(state.body).toMatchObject({
      invariant_ok: true,
      nights: [{ booked: LIMIT + 8 }, { booked: LIMIT + 8 }],
    });
    waiting = more;
  });

  it('answers a repeated delivery with the recorded decision', async () => {
    const [requestId] = waiting as [string];
    expect(await effect(requestId)).toEqual({ decision: 'done', deliveries: 1 });

    const replay = await http().put(`/v1/channel-effects/${requestId}`).set(auth).expect(200);
    contract.check('applyChannelEffect', replay);
    expect(replay.body).toMatchObject({ decision: 'done', deliveries: 2 });
    expect(replay.body).toHaveProperty('booking_id', expect.any(String));

    // the broker delivering the same task again
    await producer.send({
      topic,
      messages: [{ key: requestId, value: JSON.stringify({ request_id: requestId }) }],
    });
    await until(async () => (await effect(requestId))?.deliveries === 3);
    expect(await bookings(requestId)).toBe(1);
    const state = await http().get(`/v1/room-night/${room}`).set(auth).expect(200);
    expect(state.body).toMatchObject({ invariant_ok: true, nights: [{ booked: LIMIT + 8 }, {}] });
  });

  it('applies one effect however many deliveries arrive at once', async () => {
    await executor?.close();
    executor = undefined;
    const small = await roomType(1);
    const requestId = await submit(small);
    const answers = await Promise.all(
      Array.from({ length: 8 }, () => http().put(`/v1/channel-effects/${requestId}`).set(auth)),
    );
    expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(200));
    expect(await effect(requestId)).toEqual({ decision: 'done', deliveries: 8 });
    expect(await bookings(requestId)).toBe(1);

    // a rejection is a decision too and is returned again
    const late = await submit(small);
    for (const deliveries of [1, 2]) {
      const answer = await http().put(`/v1/channel-effects/${late}`).set(auth).expect(200);
      expect(answer.body).toMatchObject({ decision: 'rejected', reason: 'sold_out', deliveries });
    }
    expect((await http().get(`/v1/room-night/${small}`).set(auth)).body).toMatchObject({
      invariant_ok: true,
    });
  });

  it('records a failure that a repeat cannot cure', async () => {
    const broken = await roomType(1);
    await db.query(`
      CREATE FUNCTION refuse_effect() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER refuse BEFORE INSERT ON channel_booking
        FOR EACH ROW EXECUTE FUNCTION refuse_effect()`);
    try {
      const requestId = await submit(broken);
      const answer = await http().put(`/v1/channel-effects/${requestId}`).set(auth).expect(200);
      contract.check('applyChannelEffect', answer);
      expect(answer.body).toMatchObject({ decision: 'failed', reason: 'processing_error' });
      expect(await finalStates([requestId])).toEqual({ failed: 1 });
    } finally {
      await db.query('DROP TRIGGER refuse ON channel_booking; DROP FUNCTION refuse_effect()');
    }
  });

  it('refuses a wrong token and an unknown request', async () => {
    contract.check(
      'applyChannelEffect',
      await http().put('/v1/channel-effects/none').set(auth).expect(404),
    );
    contract.check('applyChannelEffect', await http().put('/v1/channel-effects/none').expect(401));
  });

  it('has no receiver while the local pool processes the requests', async () => {
    const local = await startApp({ ROLE: 'compute', API_TOKEN: TOKEN, INSTANCE: `local-${run}` });
    try {
      contract.check(
        'applyChannelEffect',
        await request(local.getHttpServer()).put('/v1/channel-effects/x').set(auth).expect(409),
      );
    } finally {
      await local.close();
    }
  });
});
