/** Lab 6 of the Web part: readiness and the stop of an instance after SIGTERM. */
import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from 'pg';
import { startApp } from './api';
import { loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

jest.setTimeout(30_000);

const url = async (app: NestExpressApplication) =>
  (await app.getUrl()).replace('[::1]', 'localhost');

const get = async (address: string) => {
  const response = await fetch(address);
  return {
    status: response.status,
    connection: response.headers.get('connection'),
    type: (response.headers.get('content-type') ?? '').split(';')[0]!,
    text: await response.text(),
  };
};

describe('readiness and graceful shutdown', () => {
  const contract = loadContract('web.openapi.yaml');

  it('is ready while the database answers', async () => {
    const app = await startApp({ ROLE: 'api' });
    const ready = await get(`${await url(app)}/ready`);
    expect(ready.status).toBe(200);
    contract.check('getReady', ready);
    await app.close();
  });

  it('is not ready, but alive, without its database', async () => {
    const app = await startApp({
      ROLE: 'api',
      DATABASE_URL: 'postgresql://app:app@127.0.0.1:1/app',
    });
    const base = await url(app);
    const ready = await get(`${base}/ready`);
    expect(ready.status).toBe(503);
    contract.check('getReady', ready);
    expect((await get(`${base}/health`)).status).toBe(200);
    await app.close();
  });

  it('finishes started requests, reports 503 and then accepts nothing', async () => {
    const app = await startApp({ ROLE: 'api', SHUTDOWN_DRAIN_MS: '500' });
    const base = await url(app);
    // a request that waits for a row lock held by somebody else
    const lock = new Client({ connectionString: TEST_DATABASE_URL });
    await lock.connect();
    await lock.query('BEGIN');
    await lock.query(`SELECT 1 FROM app_user WHERE id = 'u-guest1' FOR UPDATE`);
    const login = fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'guest1', password: 'guest1-pass' }),
    });
    await sleep(200);

    const closed = app.close();
    await sleep(100);
    const draining = await get(`${base}/ready`);
    expect(draining).toMatchObject({ status: 503, connection: 'close' });
    // the drain is over: the socket no longer listens
    await sleep(700);
    await expect(fetch(`${base}/health`)).rejects.toThrow();

    await lock.query('COMMIT');
    await lock.end();
    expect((await login).status).toBe(200);
    await closed;
  });
});
