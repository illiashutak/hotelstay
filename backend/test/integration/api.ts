/** The api role in this process, and rooms of its own for every test. */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { loadConfig } from '../../src/platform/config';
import { configureApp } from '../../src/platform/configure-app';
import { JsonLogger } from '../../src/platform/json-logger';
import { rootModule } from '../../src/roles/root-module';
import { TEST_DATABASE_URL } from './database-url';

export interface TestApi {
  app: NestExpressApplication;
  server: () => App;
  db: Client;
  /** Headers of a demo user who is logged in. */
  auth(userId: string): { Authorization: string };
  /** A room type of hotel h-kyiv on sale for June 2027 at 1000, 1001, ... minor units. */
  roomType(rooms: number): Promise<string>;
  available(roomTypeId: string, from: string, nights: number): Promise<number[]>;
  close(): Promise<void>;
}

export async function startApp(env: Record<string, string>): Promise<NestExpressApplication> {
  const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, ...env });
  const module = await Test.createTestingModule({ imports: [rootModule(config)] })
    .overrideProvider(JsonLogger)
    .useValue(new JsonLogger('test', () => undefined))
    .compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger: false });
  configureApp(app);
  // one listening server for all requests, including parallel ones
  await app.listen(0, '127.0.0.1');
  return app;
}

export async function startApi(): Promise<TestApi> {
  const app = await startApp({ ROLE: 'api' });
  const server = () => app.getHttpServer() as App;

  const db = new Client({ connectionString: TEST_DATABASE_URL });
  await db.connect();
  // the logins also make the pool, which connects lazily, do so before the first test
  const tokens = new Map<string, string>();
  for (const [userId, login] of [
    ['u-guest1', 'guest1'],
    ['u-guest2', 'guest2'],
    ['u-staff', 'admin'],
  ] as const) {
    const response = await request(server())
      .post('/v1/auth/login')
      .send({ login, password: `${login}-pass` })
      .expect(200);
    tokens.set(userId, (response.body as { access_token: string }).access_token);
  }

  return {
    app,
    server,
    db,
    auth: (userId) => ({ Authorization: `Bearer ${tokens.get(userId) ?? 'unknown-token'}` }),
    async roomType(rooms) {
      const id = `rt-${randomUUID()}`;
      await db.query(
        `INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ($1, 'h-kyiv', $1, $2)`,
        [id, rooms],
      );
      await db.query(
        `INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
         SELECT $1, night::date, $2, $2, 1000 + extract(day FROM night)::int - 1
           FROM generate_series('2027-06-01'::timestamp, '2027-06-30', '1 day') AS night`,
        [id, rooms],
      );
      return id;
    },
    async available(roomTypeId, from, nights) {
      const { rows } = await db.query<{ available: number }>(
        `SELECT available FROM room_night
          WHERE room_type_id = $1 AND night >= $2::date AND night < $2::date + $3::int
          ORDER BY night`,
        [roomTypeId, from, nights],
      );
      return rows.map((row) => row.available);
    },
    async close() {
      await db.end();
      await app.close();
    },
  };
}
