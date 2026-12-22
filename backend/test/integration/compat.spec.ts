/**
 * Web lab 6, compatibility: the saved requests of the client of version 1 (docs/client-v1.json)
 * against the new server with the new behaviour switched on, and a message of the old schema
 * handled by the new worker.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { fingerprint } from '../../src/bookings/idempotency';
import { Gateway } from '../../src/payments/gateway';
import { PrepaymentHandler } from '../../src/payments/prepayment-handler';
import { loadConfig } from '../../src/platform/config';
import { Database } from '../../src/platform/database';
import type { Faults } from '../../src/platform/faults';
import { JsonLogger } from '../../src/platform/json-logger';
import type { DomainEvent } from '../../src/platform/outbox';
import { startApi, startApp, type TestApi } from './api';
import { TEST_DATABASE_URL } from './database-url';

jest.setTimeout(60_000);

interface Saved {
  name: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  headers?: Record<string, string>;
  body?: object;
  status: number;
  reads: string[];
  saves?: Record<string, string>;
}

const source = readFileSync(join(__dirname, '../../../docs/client-v1.json'), 'utf8');
const values: Record<string, string> = { run: randomUUID().slice(0, 8) };
const filled = <T>(part: T): T =>
  JSON.parse(
    JSON.stringify(part).replace(/\{(\w+)\}/g, (text, name: string) => values[name] ?? text),
  ) as T;
const client = JSON.parse(source) as {
  requests: Saved[];
  stored_idempotency: {
    key: string;
    body: object;
    fingerprint_of: unknown[];
    response: object;
  };
  events: { prepayment_requested: Pick<DomainEvent, 'type' | 'entity_version' | 'data'> };
};

const at = (body: unknown, path: string): unknown =>
  path.split('.').reduce((value, key) => (value as Record<string, unknown>)?.[key], body);

describe('client of the previous version', () => {
  let api: TestApi;

  beforeAll(async () => {
    api = await startApi();
    values['room_type'] = await api.roomType(3);
    await api.db.query(`UPDATE feature_flag SET enabled = true WHERE name = 'service_packages'`);
  });

  afterAll(async () => {
    await api.db.query(`UPDATE feature_flag SET enabled = false WHERE name = 'service_packages'`);
    await api.close();
  });

  const send = (saved: Saved) => {
    const method = saved.method.toLowerCase() as 'get' | 'post' | 'patch';
    let test = request(api.server())[method](filled(saved.path));
    if (values['token']) {
      test = test.set('Authorization', `Bearer ${values['token']}`);
    }
    for (const [name, value] of Object.entries(filled(saved.headers ?? {}))) {
      test = test.set(name, value);
    }
    return saved.body ? test.send(filled(saved.body)) : test;
  };

  it('gets every answer it can read to its saved requests', async () => {
    for (const saved of client.requests) {
      const response = await send(saved);
      expect([saved.name, response.status]).toEqual([saved.name, saved.status]);
      for (const path of saved.reads) {
        expect([saved.name, path, at(response.body, path)]).not.toEqual([
          saved.name,
          path,
          undefined,
        ]);
      }
      for (const [name, path] of Object.entries(saved.saves ?? {})) {
        values[name] = String(at(response.body, path));
      }
    }
  });

  it('gets the stored outcome of a key saved before the upgrade', async () => {
    const stored = filled(client.stored_idempotency);
    await api.db.query(
      `INSERT INTO idempotency_key
         (user_id, operation, key, fingerprint, state, status, response, expires_at)
       VALUES ('u-guest1', 'createBooking', $1, $2, 'completed', 201, $3, now() + interval '1 day')`,
      [stored.key, fingerprint(stored.fingerprint_of), JSON.stringify(stored.response)],
    );
    const response = await request(api.server())
      .post('/v1/bookings')
      .set('Authorization', `Bearer ${values['token']}`)
      .set('Idempotency-Key', stored.key)
      .send(stored.body)
      .expect(201);
    expect(response.body).toEqual(stored.response);
  });

  it('has its event of the old schema processed by the new worker', async () => {
    let gateway: NestExpressApplication | undefined;
    const database = new Database(loadConfig({ ROLE: 'api', DATABASE_URL: TEST_DATABASE_URL }));
    try {
      gateway = await startApp({
        ROLE: 'simulator',
        SIM_DELAY_MS: '0',
        SIM_ERROR_SHARE: '0',
        SIM_REJECT_SHARE: '0',
      });
      const port = (gateway.getHttpServer() as { address(): AddressInfo }).address().port;
      const config = loadConfig({
        ROLE: 'worker',
        DATABASE_URL: TEST_DATABASE_URL,
        KAFKA_BOOTSTRAP: 'unused:9092',
        GATEWAY_URL: `http://127.0.0.1:${port}`,
      });
      const booking = await send(
        client.requests.find((each) => each.path === '/v1/bookings' && each.method === 'POST')!,
      ).set('Idempotency-Key', `old-event-${values['run']}`);
      const bookingId = (booking.body as { id: string }).id;
      const operation = await request(api.server())
        .post(`/v1/bookings/${bookingId}/prepayments`)
        .set('Authorization', `Bearer ${values['token']}`)
        .set('Idempotency-Key', `old-event-pay-${values['run']}`)
        .expect(202);
      values['operation'] = (operation.body as { id: string }).id;

      const event = {
        ...filled(client.events.prepayment_requested),
        id: randomUUID(),
        entity_id: bookingId,
        occurred_at: new Date().toISOString(),
      };
      const handler = new PrepaymentHandler(
        database,
        new Gateway(config),
        { hit: () => undefined } as unknown as Faults,
        new JsonLogger('test', () => undefined),
      );
      await handler.handle(event, () => Promise.resolve());

      const rows = await api.db.query<{ status: string; data: object }>(
        `SELECT b.status, n.data FROM booking b
           JOIN notification n ON n.data ->> 'booking_id' = b.id::text
          WHERE b.id = $1`,
        [bookingId],
      );
      // no packages were chosen, so the payload has the shape of version 1
      expect(rows.rows).toEqual([
        {
          status: 'confirmed',
          data: { booking_id: bookingId, operation_id: values['operation'] },
        },
      ]);
    } finally {
      await database.onApplicationShutdown();
      await gateway?.close();
    }
  });
});
