/** Lab 5: the feed, the tickets and the two WebSocket gateways on PostgreSQL and Kafka. */
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type Admin, Kafka, logLevel } from 'kafkajs';
import request from 'supertest';
import { WebSocket } from 'ws';
import type { Notification } from '../../src/notifications/notification';
import { notify } from '../../src/notifications/notify';
import { loadConfig } from '../../src/platform/config';
import { Database } from '../../src/platform/database';
import { startApi, startApp, type TestApi } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

const BROKER = process.env['TEST_KAFKA'] ?? 'localhost:9094';
const ORIGIN = 'http://localhost:8081';
const GUEST = 'u-guest1';
const OTHER = 'u-guest2';

jest.setTimeout(60_000);

interface Channel {
  socket: WebSocket;
  frames: Notification[];
  closed: Promise<number>;
}

/** An open channel, or the HTTP status that refused it. */
function open(gateway: NestExpressApplication, ticket: string, origin = ORIGIN) {
  const { port } = (gateway.getHttpServer() as { address(): AddressInfo }).address();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?ticket=${ticket}`, { origin });
  const frames: Notification[] = [];
  socket.on('message', (data: Buffer) => frames.push(JSON.parse(data.toString()) as Notification));
  const closed = new Promise<number>((resolve) => socket.on('close', resolve));
  return new Promise<Channel | number>((resolve, reject) => {
    socket.on('open', () => resolve({ socket, frames, closed }));
    socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    socket.on('error', reject);
  });
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('notifications', () => {
  const run = randomUUID().slice(0, 8);
  const env = {
    KAFKA_BOOTSTRAP: BROKER,
    EVENTS_TOPIC: `test-events5-${run}`,
    NOTIFICATIONS_TOPIC: `test-notifications-${run}`,
    OUTBOX_POLL_MS: '50',
  };
  let api: TestApi;
  let contract: Contract;
  let database: Database;
  let admin: Admin;
  let publisher: NestExpressApplication;
  let gatewayA: NestExpressApplication;
  let gatewayB: NestExpressApplication;

  beforeAll(async () => {
    api = await startApi();
    contract = loadContract('web.openapi.yaml');
    database = new Database(loadConfig({ ROLE: 'api', DATABASE_URL: TEST_DATABASE_URL }));
    admin = new Kafka({ brokers: [BROKER], logLevel: logLevel.NOTHING }).admin();
    await admin.connect();
    await admin.createTopics({
      topics: [env.EVENTS_TOPIC, env.NOTIFICATIONS_TOPIC].map((topic) => ({ topic })),
      waitForLeaders: true,
    });
    const gateway = (name: string) =>
      startApp({ ...env, ROLE: 'gateway', INSTANCE: `gateway-${name}-${run}` });
    [gatewayA, gatewayB] = await Promise.all([gateway('a'), gateway('b')]);
    publisher = await startApp({ ...env, ROLE: 'publisher' });
  });

  afterAll(async () => {
    await publisher.close();
    await Promise.all([gatewayA.close(), gatewayB.close()]);
    await admin.deleteTopics({ topics: [env.EVENTS_TOPIC, env.NOTIFICATIONS_TOPIC] });
    await admin.disconnect();
    await database.onApplicationShutdown();
    await api.close();
  });

  const tell = (userId: string, kind = 'test.note', payload: Record<string, unknown> = {}) =>
    database.transaction((client) => notify(client, userId, kind, payload));
  const read = (path: string, user = GUEST) => request(api.server()).get(path).set(api.auth(user));
  const head = async (user = GUEST) =>
    ((await read('/v1/me/notifications/head', user).expect(200)).body as { position: number })
      .position;
  const feed = async (after: number, user = GUEST, limit = 100) =>
    (
      (await read(`/v1/me/notifications?after=${after}&limit=${limit}`, user).expect(200)).body as {
        items: Notification[];
      }
    ).items;
  const logIn = async (login = 'guest1') => {
    const response = await request(api.server())
      .post('/v1/auth/login')
      .send({ login, password: `${login}-pass` })
      .expect(200);
    return `Bearer ${(response.body as { access_token: string }).access_token}`;
  };
  const ticket = async (authorization: string) => {
    const response = await request(api.server())
      .post('/v1/ws-tickets')
      .set('Authorization', authorization)
      .expect(201);
    contract.check('createWsTicket', response);
    return (response.body as { ticket: string }).ticket;
  };
  const channel = async (gateway: NestExpressApplication, authorization: string) =>
    (await open(gateway, await ticket(authorization))) as Channel;

  /** Sends until the channel hears: the consumer of a new gateway group starts at the end. */
  async function warm(user: string, listening: Channel[]) {
    for (let i = 0; i < 100 && listening.some((each) => each.frames.length === 0); i += 1) {
      await tell(user, 'test.warm');
      await sleep(200);
    }
    await sleep(500);
    listening.forEach((each) => each.frames.splice(0));
  }

  describe('the feed', () => {
    it('lists own notifications after a position, in order', async () => {
      const before = await head();
      await tell(GUEST, 'test.first', { n: 1 });
      await tell(OTHER, 'test.foreign');
      await tell(GUEST, 'test.second', { n: 2 });

      const response = await read(`/v1/me/notifications?after=${before}`).expect(200);
      contract.check('listNotifications', response);
      const items = (response.body as { items: Notification[] }).items;
      expect(items.map((each) => [each.position, each.kind, each.payload])).toEqual([
        [before + 1, 'test.first', { n: 1 }],
        [before + 2, 'test.second', { n: 2 }],
      ]);
      expect(await head()).toBe(before + 2);
      contract.check('getNotificationsHead', await read('/v1/me/notifications/head'));
      expect((await feed(before, GUEST, 1)).map((each) => each.position)).toEqual([before + 1]);
      expect(await feed(before + 2)).toEqual([]);
    });

    it('refuses strangers and bad parameters', async () => {
      for (const [operation, path] of [
        ['listNotifications', '/v1/me/notifications'],
        ['getNotificationsHead', '/v1/me/notifications/head'],
      ] as const) {
        contract.check(operation, await request(api.server()).get(path).expect(401));
      }
      contract.check(
        'createWsTicket',
        await request(api.server()).post('/v1/ws-tickets').expect(401),
      );
      contract.check('listNotifications', await read('/v1/me/notifications?after=-1').expect(422));
      await read('/v1/me/notifications?limit=1000').expect(422);
    });

    it('gives positions without gaps to transactions that commit at once', async () => {
      const before = await head(OTHER);
      await Promise.all(Array.from({ length: 20 }, () => tell(OTHER)));
      expect((await feed(before, OTHER)).map((each) => each.position)).toEqual(
        Array.from({ length: 20 }, (_, i) => before + 1 + i),
      );
    });

    it('tells the guests of a closed room type once, and offers another', async () => {
      const room = await api.roomType(2);
      const book = await request(api.server())
        .post('/v1/bookings')
        .set(api.auth(GUEST))
        .set('Idempotency-Key', randomUUID())
        .send({ room_type_id: room, check_in: '2027-06-10', nights: 2 })
        .expect(201);
      const before = await head();
      const close = () =>
        request(api.server())
          .post(`/v1/room-types/${room}/close`)
          .set(api.auth('u-staff'))
          .send({ from: '2027-06-11', to: '2027-06-13' })
          .expect(200);
      expect((await close()).body).toMatchObject({ closed_nights: 2, affected_bookings: 1 });
      expect((await close()).body).toMatchObject({ closed_nights: 2, affected_bookings: 1 });

      const items = await feed(before);
      expect(items.map((each) => each.kind)).toEqual(['room_type.closed']);
      expect(items[0]!.payload).toMatchObject({
        booking_id: (book.body as { id: string }).id,
        room_type_id: room,
      });
      expect(typeof items[0]!.payload['suggested_room_type_id']).toBe('string');
    });
  });

  describe('the gateways', () => {
    it('deliver to both clients of a user and to nobody else', async () => {
      const [guest, other] = [await logIn(), await logIn('guest2')];
      const first = await channel(gatewayA, guest);
      const second = await channel(gatewayB, guest);
      const stranger = await channel(gatewayA, other);
      await warm(GUEST, [first, second]);

      await tell(GUEST, 'booking.confirmed', { booking_id: 'b-1' });
      await until(() => first.frames.length > 0 && second.frames.length > 0, 'both frames');
      await sleep(300);
      const position = await head();
      for (const each of [first, second]) {
        expect(each.frames).toEqual([
          expect.objectContaining({ position, kind: 'booking.confirmed' }),
        ]);
      }
      expect(first.frames[0]).toEqual((await feed(position - 1))[0]);
      expect(stranger.frames).toEqual([]);
      [first, second, stranger].forEach((each) => each.socket.close());
    });

    it('take a ticket once, from the origin of the client, within 30 s', async () => {
      const guest = await logIn();
      const used = await ticket(guest);
      const accepted = (await open(gatewayA, used)) as Channel;
      expect(await open(gatewayB, used)).toBe(403);
      accepted.socket.close();

      const foreign = await ticket(guest);
      expect(await open(gatewayA, foreign, 'http://localhost:8082')).toBe(403);
      // the foreign page did not use it up
      ((await open(gatewayA, foreign)) as Channel).socket.close();

      const late = await ticket(guest);
      await api.db.query(`UPDATE ws_ticket SET expires_at = now() - interval '1 second'`);
      expect(await open(gatewayA, late)).toBe(403);
      expect(await open(gatewayA, 'no-such-ticket')).toBe(403);
      expect(await open(gatewayA, '')).toBe(403);
    });

    it('close the connections of a session that logs out, and only those', async () => {
      const [first, second] = [await logIn(), await logIn()];
      const leaving = await channel(gatewayA, first);
      const alsoLeaving = await channel(gatewayB, first);
      const staying = await channel(gatewayA, second);
      const unused = await ticket(first);

      await request(api.server()).post('/v1/auth/logout').set('Authorization', first).expect(204);

      expect(await leaving.closed).toBe(1008);
      expect(await alsoLeaving.closed).toBe(1008);
      expect(staying.socket.readyState).toBe(WebSocket.OPEN);
      expect(await open(gatewayA, unused)).toBe(403);
      staying.socket.close();
    });

    it('are refused while a gateway stops, and closed one by one with 1012', async () => {
      const spare = await startApp({
        ...env,
        ROLE: 'gateway',
        INSTANCE: `gateway-c-${run}`,
        SHUTDOWN_DRAIN_MS: '400',
      });
      const guest = await logIn();
      const closedAt: number[] = [];
      const codes: Promise<number>[] = [];
      for (let i = 0; i < 4; i += 1) {
        const connected = await channel(spare, guest);
        codes.push(connected.closed.finally(() => closedAt.push(Date.now())));
      }
      const late = await ticket(guest);

      const stopping = spare.close();
      await sleep(20);
      expect(await open(spare, late)).toBe(503);
      expect(await Promise.all(codes)).toEqual([1012, 1012, 1012, 1012]);
      await stopping;
      // four connections over a drain of 400 ms: one every 100 ms, not all at once
      expect(Math.max(...closedAt) - Math.min(...closedAt)).toBeGreaterThanOrEqual(200);
    });
  });
});
