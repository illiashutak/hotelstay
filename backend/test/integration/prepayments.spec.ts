/** Lab 4: the long operation, the outbox, the handler and the gateway on PostgreSQL and Kafka. */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type Admin, Kafka, logLevel } from 'kafkajs';
import request from 'supertest';
import type { Operation } from '../../src/payments/operation';
import { Gateway } from '../../src/payments/gateway';
import { PrepaymentHandler } from '../../src/payments/prepayment-handler';
import { publishBatch } from '../../src/payments/publish-batch';
import { loadConfig } from '../../src/platform/config';
import { Database } from '../../src/platform/database';
import type { FaultPlace, Faults } from '../../src/platform/faults';
import { JsonLogger } from '../../src/platform/json-logger';
import type { DomainEvent } from '../../src/platform/outbox';
import { startApi, startApp, type TestApi } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

const BROKER = process.env['TEST_KAFKA'] ?? 'localhost:9094';
const GUEST = 'u-guest1';
const OTHER = 'u-guest2';

jest.setTimeout(60_000);

const url = (app: NestExpressApplication) =>
  `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
const startGateway = (rejectShare: number) =>
  startApp({
    ROLE: 'simulator',
    SIM_DELAY_MS: '0',
    SIM_ERROR_SHARE: '0',
    SIM_REJECT_SHARE: String(rejectShare),
    SIM_REJECT_REASONS: 'недостатньо коштів',
  });
const silent = new JsonLogger('test', () => undefined);
const noHeartbeat = () => Promise.resolve();

describe('prepayment as a long operation', () => {
  let api: TestApi;
  let contract: Contract;
  let accepting: NestExpressApplication;
  let rejecting: NestExpressApplication;
  let database: Database;

  beforeAll(async () => {
    api = await startApi();
    contract = loadContract('web.openapi.yaml');
    [accepting, rejecting] = await Promise.all([startGateway(0), startGateway(1)]);
    database = new Database(loadConfig({ ROLE: 'api', DATABASE_URL: TEST_DATABASE_URL }));
  });

  afterAll(async () => {
    await database.onApplicationShutdown();
    await Promise.all([accepting.close(), rejecting.close()]);
    await api.close();
  });

  const book = async (room: string, user = GUEST) => {
    const response = await request(api.server())
      .post('/v1/bookings')
      .set(api.auth(user))
      .set('Idempotency-Key', randomUUID())
      .send({ room_type_id: room, check_in: '2027-06-01', nights: 2 })
      .expect(201);
    return (response.body as { id: string }).id;
  };
  const prepay = (bookingId: string, key: string = randomUUID(), user = GUEST) =>
    request(api.server())
      .post(`/v1/bookings/${bookingId}/prepayments`)
      .set(api.auth(user))
      .set('Idempotency-Key', key);
  const read = (path: string, user = GUEST) => request(api.server()).get(path).set(api.auth(user));
  const operation = async (id: string) =>
    (await read(`/v1/operations/${id}`).expect(200)).body as Operation;
  const booking = async (id: string) =>
    (await read(`/v1/bookings/${id}`).expect(200)).body as { status: string; version: number };
  const events = async (bookingId: string) =>
    (
      await api.db.query<{ type: string; entity_version: number; data: Record<string, string> }>(
        'SELECT type, entity_version, data FROM outbox WHERE entity_id = $1 ORDER BY seq',
        [bookingId],
      )
    ).rows;
  const notifications = async (bookingId: string) =>
    (
      await api.db.query<{ type: string; position: string }>(
        `SELECT type, position FROM notification WHERE data ->> 'booking_id' = $1 ORDER BY position`,
        [bookingId],
      )
    ).rows;
  const effects = async (operationId: string, gateway = accepting) => {
    const response = await request(gateway.getHttpServer())
      .get(`/effects?key=${operationId}`)
      .expect(200);
    return (response.body as { effects: Record<string, { effects: number }> }).effects[operationId]!
      .effects;
  };
  const runOut = (bookingId: string) =>
    api.db.query(`UPDATE booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      bookingId,
    ]);

  /** Publishes everything and returns the events about one booking. */
  async function publish(bookingId: string): Promise<DomainEvent[]> {
    const sent: DomainEvent[] = [];
    while (await publishBatch(database, (batch) => Promise.resolve(void sent.push(...batch)))) {
      // until the outbox is empty
    }
    return sent.filter((event) => event.entity_id === bookingId);
  }

  async function requested(rooms = 2) {
    const room = await api.roomType(rooms);
    const bookingId = await book(room);
    const response = await prepay(bookingId).expect(202);
    const sent = await publish(bookingId);
    const event = sent.find((each) => each.type === 'prepayment.requested')!;
    return { room, bookingId, operationId: (response.body as Operation).id, event };
  }

  function handler(gateway = accepting, atFault: (place: FaultPlace) => void = () => undefined) {
    const config = loadConfig({
      ROLE: 'worker',
      DATABASE_URL: TEST_DATABASE_URL,
      KAFKA_BOOTSTRAP: BROKER,
      GATEWAY_URL: url(gateway),
    });
    const faults = { hit: atFault } as Faults;
    return new PrepaymentHandler(database, new Gateway(config), faults, silent);
  }

  describe('POST /v1/bookings/{id}/prepayments', () => {
    it('answers 202 with Location and writes the event, calling nobody', async () => {
      const bookingId = await book(await api.roomType(1));
      const response = await prepay(bookingId).expect(202);
      contract.check('createPrepayment', response);
      const created = response.body as Operation;
      expect(created).toMatchObject({ status: 'pending', version: 1, result: null });
      expect(response.headers['location']).toBe(`/v1/operations/${created.id}`);
      expect(response.headers['retry-after']).toBe('2');
      expect(await events(bookingId)).toEqual([
        { type: 'booking.created', entity_version: 1, data: {} },
        { type: 'prepayment.requested', entity_version: 1, data: { operation_id: created.id } },
      ]);
      expect((await booking(bookingId)).status).toBe('held');
      expect(await effects(created.id)).toBe(0);
    });

    it('returns the same operation for the same key and refuses a second one', async () => {
      const room = await api.roomType(2);
      const [first, second] = [await book(room), await book(room)];
      const key = randomUUID();
      const created = (await prepay(first, key).expect(202)).body as Operation;
      const repeat = await prepay(first, key).expect(202);
      expect((repeat.body as Operation).id).toBe(created.id);
      expect(repeat.headers['location']).toBe(`/v1/operations/${created.id}`);

      const otherBooking = await prepay(second, key).expect(422);
      contract.check('createPrepayment', otherBooking);
      const otherKey = await prepay(first).expect(409);
      contract.check('createPrepayment', otherKey);
      expect((await events(first)).length).toBe(2);
    });

    it('is only for the owner of a hold that has not run out', async () => {
      const room = await api.roomType(3);
      const bookingId = await book(room);
      contract.check('createPrepayment', await prepay(bookingId, randomUUID(), OTHER).expect(404));
      await prepay('not-an-id').expect(404);
      contract.check(
        'createPrepayment',
        await request(api.server()).post(`/v1/bookings/${bookingId}/prepayments`).expect(401),
      );
      contract.check(
        'createPrepayment',
        await request(api.server())
          .post(`/v1/bookings/${bookingId}/prepayments`)
          .set(api.auth(GUEST))
          .expect(400),
      );
      await prepay(bookingId).send({ amount_minor: 1 }).expect(422);

      await runOut(bookingId);
      await prepay(bookingId).expect(409);
      const cancelled = await book(room);
      await request(api.server())
        .post(`/v1/bookings/${cancelled}/cancel`)
        .set(api.auth(GUEST))
        .expect(200);
      await prepay(cancelled).expect(409);
      expect((await events(cancelled)).map((each) => each.type)).toEqual([
        'booking.created',
        'booking.cancelled',
      ]);
    });

    it('shows the state of an operation to its owner only', async () => {
      const bookingId = await book(await api.roomType(1));
      const id = ((await prepay(bookingId).expect(202)).body as Operation).id;
      const own = await read(`/v1/operations/${id}`).expect(200);
      contract.check('getOperation', own);
      expect(own.headers['retry-after']).toBe('2');
      contract.check('getOperation', await read(`/v1/operations/${id}`, OTHER).expect(404));
      await read(`/v1/operations/${randomUUID()}`).expect(404);
      await read('/v1/operations/nonsense').expect(404);
      contract.check(
        'getOperation',
        await request(api.server()).get(`/v1/operations/${id}`).expect(401),
      );
    });
  });

  describe('publisher', () => {
    it('leaves the rows another publisher holds to it', async () => {
      const bookingId = await book(await api.roomType(1));
      await publish(bookingId);
      await prepay(bookingId).expect(202);
      const other = await book(await api.roomType(1));

      // the first publisher takes one row and waits for the broker
      const first: DomainEvent[] = [];
      let confirm = () => {};
      let taken = () => {};
      const sending = new Promise<void>((resolve) => (taken = resolve));
      const held = publishBatch(
        database,
        (batch) => {
          first.push(...batch);
          taken();
          return new Promise<void>((resolve) => (confirm = resolve));
        },
        1,
      );
      await sending;
      const second: DomainEvent[] = [];
      await publishBatch(database, (batch) => Promise.resolve(void second.push(...batch)));
      confirm();
      await held;

      expect(first.map((each) => each.entity_id)).toEqual([bookingId]);
      expect(second.map((each) => each.entity_id)).toEqual([other]);
    });

    it('sends the same ids again when the broker did not confirm', async () => {
      const bookingId = await book(await api.roomType(1));
      const attempts: string[][] = [];
      const ids = (batch: DomainEvent[]) => attempts.push(batch.map((each) => each.id));
      await expect(
        publishBatch(database, (batch) => {
          ids(batch);
          return Promise.reject(new Error('no broker'));
        }),
      ).rejects.toThrow('no broker');
      await publishBatch(database, (batch) => Promise.resolve(void ids(batch)));
      expect(attempts[1]).toEqual(attempts[0]);
      expect(await publish(bookingId)).toEqual([]);
    });
  });

  describe('handler', () => {
    it('confirms the booking once, however often the event is delivered', async () => {
      const { bookingId, operationId, event } = await requested();
      const handle = handler();
      await handle.handle(event, noHeartbeat);
      await handle.handle(event, noHeartbeat);

      const done = await operation(operationId);
      expect(done).toMatchObject({ status: 'succeeded', version: 3 });
      expect(done.result).toMatchObject({ amount_minor: 1000, currency: 'UAH' });
      const response = await read(`/v1/operations/${operationId}`).expect(200);
      contract.check('getOperation', response);
      expect(response.headers['retry-after']).toBeUndefined();
      expect(await booking(bookingId)).toMatchObject({ status: 'confirmed', version: 2 });
      expect(await effects(operationId)).toBe(1);
      expect((await events(bookingId)).map((each) => each.type)).toEqual([
        'booking.created',
        'prepayment.requested',
        'prepayment.succeeded',
      ]);
      expect((await notifications(bookingId)).map((each) => each.type)).toEqual([
        'booking.confirmed',
      ]);
      await prepay(bookingId).expect(409);
    });

    it('gives one effect and one notification for two deliveries at once', async () => {
      const { bookingId, operationId, event } = await requested();
      const handle = handler();
      await Promise.all([handle.handle(event, noHeartbeat), handle.handle(event, noHeartbeat)]);
      expect(await effects(operationId)).toBe(1);
      expect((await notifications(bookingId)).length).toBe(1);
    });

    it('records a refusal with its reason and lets the guest try again', async () => {
      const { bookingId, operationId, event } = await requested();
      await handler(rejecting).handle(event, noHeartbeat);

      expect(await operation(operationId)).toMatchObject({
        status: 'failed',
        result: { reason: 'недостатньо коштів' },
      });
      expect(await booking(bookingId)).toMatchObject({ status: 'held', version: 1 });
      expect((await events(bookingId)).map((each) => each.type)).not.toContain(
        'prepayment.succeeded',
      );
      expect((await notifications(bookingId)).map((each) => each.type)).toEqual([
        'prepayment.failed',
      ]);
      await prepay(bookingId).expect(202);
    });

    it('repeats while the gateway is unavailable', async () => {
      const { operationId, event } = await requested();
      await request(accepting.getHttpServer()).post('/admin/unavailable?seconds=1').expect(200);
      const handled = handler().handle(event, noHeartbeat);
      await sleep(300);
      expect((await operation(operationId)).status).toBe('running');
      await handled;
      expect((await operation(operationId)).status).toBe('succeeded');
      expect(await effects(operationId)).toBe(1);
    });

    it('repeats the call with the same key after a crash before the commit', async () => {
      const { bookingId, operationId, event } = await requested();
      const crash = () => {
        throw new Error('crash');
      };
      await expect(handler(accepting, crash).handle(event, noHeartbeat)).rejects.toThrow('crash');
      expect((await operation(operationId)).status).toBe('running');
      expect(await effects(operationId)).toBe(1);

      await handler().handle(event, noHeartbeat);
      expect((await operation(operationId)).status).toBe('succeeded');
      expect(await effects(operationId)).toBe(1);
      expect((await notifications(bookingId)).length).toBe(1);
    });

    it('charges nothing for a hold that ran out before the first call', async () => {
      const { room, bookingId, operationId, event } = await requested(1);
      await runOut(bookingId);
      await handler().handle(event, noHeartbeat);
      const failed = await operation(operationId);
      expect(failed.status).toBe('failed');
      expect(failed.result).toEqual({ reason: 'the booking is expired, nothing was charged' });
      expect(await effects(operationId)).toBe(0);
      expect(
        (
          await read(`/v1/room-types/${room}/availability?from=2027-06-01&to=2027-06-03`).expect(
            200,
          )
        ).body,
      ).toMatchObject({ nights: [{ available: 1 }, { available: 1 }] });
    });

    it('does not confirm after expires_at and asks for a refund', async () => {
      const { room, bookingId, operationId, event } = await requested(1);
      // the hold runs out while the gateway answers, before the outcome is committed
      // eslint-disable-next-line @typescript-eslint/unbound-method -- applied to the instance below
      const charge = Gateway.prototype.charge;
      const slow = jest.spyOn(Gateway.prototype, 'charge').mockImplementationOnce(async function (
        this: Gateway,
        ...call
      ) {
        const result = await charge.apply(this, call);
        await runOut(bookingId);
        return result;
      });
      await handler().handle(event, noHeartbeat);
      slow.mockRestore();
      expect(await operation(operationId)).toMatchObject({
        status: 'failed',
        result: { refund_required: true },
      });
      expect((await booking(bookingId)).status).toBe('expired');
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    });
  });

  describe('through the broker', () => {
    const run = randomUUID().slice(0, 8);
    const topic = `test-events-${run}`;
    const env = {
      KAFKA_BOOTSTRAP: BROKER,
      EVENTS_TOPIC: topic,
      NOTIFICATIONS_TOPIC: `${topic}-users`,
      WORKER_GROUP: `test-worker-${run}`,
      OUTBOX_POLL_MS: '50',
    };
    let admin: Admin;
    let worker: NestExpressApplication;
    let publisher: NestExpressApplication;

    beforeAll(async () => {
      admin = new Kafka({ brokers: [BROKER], logLevel: logLevel.NOTHING }).admin();
      await admin.connect();
      await admin.createTopics({
        topics: [{ topic, numPartitions: 2 }, { topic: `${topic}-users` }],
        waitForLeaders: true,
      });
      worker = await startApp({
        ...env,
        ROLE: 'worker',
        GATEWAY_URL: url(accepting),
        WORKERS: '2',
      });
      publisher = await startApp({ ...env, ROLE: 'publisher' });
    });

    afterAll(async () => {
      await publisher.close();
      await worker.close();
      await admin.deleteTopics({ topics: [topic, `${topic}-users`] });
      await admin.disconnect();
    });

    it('takes a prepayment to the confirmed booking', async () => {
      const bookingId = await book(await api.roomType(1));
      const id = ((await prepay(bookingId).expect(202)).body as Operation).id;
      let state = await operation(id);
      for (let i = 0; i < 300 && state.status !== 'succeeded'; i += 1) {
        await sleep(100);
        state = await operation(id);
      }
      expect(state.status).toBe('succeeded');
      expect((await booking(bookingId)).status).toBe('confirmed');
      expect(await effects(id)).toBe(1);
    });
  });
});
