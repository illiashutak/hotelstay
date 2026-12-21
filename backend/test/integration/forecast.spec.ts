import { setTimeout as sleep } from 'node:timers/promises';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { startApp } from './api';
import { type Contract, loadContract } from './contract';

interface Job {
  id: string;
  state: string;
  result: { value: number; reference: number; relative_error: number; workers: number } | null;
}

describe('POST /v1/compute', () => {
  let app: NestExpressApplication;
  let contract: Contract;

  beforeAll(async () => {
    app = await startApp({ ROLE: 'compute', API_TOKEN: 'test-token' });
    contract = loadContract('dpc.openapi.yaml');
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const auth = { Authorization: 'Bearer test-token' };
  const start = (body: object) => http().post('/v1/compute').set(auth).send(body);

  async function compute(body: object): Promise<Job> {
    const accepted = await start(body).expect(202);
    contract.check('startCompute', accepted);
    expect(accepted.body).toMatchObject({ state: 'running', result: null });
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const response = await http().get(accepted.headers['location']!).set(auth).expect(200);
      if ((response.body as Job).state !== 'running') {
        contract.check('getCompute', response);
        return response.body as Job;
      }
      await sleep(10);
    }
    throw new Error('the calculation did not end');
  }

  const year = { a: 0, b: 365, n: 100_000, workers: 4 };
  /** 506 rooms × 0.6 × 365 days: the cosine adds nothing over a whole year. */
  const YEAR_NIGHTS = 506 * 0.6 * 365;

  it('gives the same value as the antiderivative with 1, 2 and 4 threads', async () => {
    for (const workers of [1, 2, 4]) {
      const job = await compute({ ...year, workers });
      expect(job.state).toBe('done');
      expect(job.result).toMatchObject({ workers });
      expect(job.result?.reference).toBeCloseTo(YEAR_NIGHTS, 6);
      expect(job.result?.relative_error).toBeLessThan(1e-9);
    }
  });

  it.each([
    ['midpoint', 'ascending'],
    ['trapezoid', 'descending'],
    ['simpson', 'ascending'],
  ])('integrates a part of the year by the %s rule, %s', async (method, order) => {
    const job = await compute({ ...year, a: 10, b: 100, method, order, rooms: 100 });
    expect(job.result?.relative_error).toBeLessThan(1e-8);
  });

  it('keeps every part with a lock', async () => {
    const job = await compute({ ...year, mode: 'lock' });
    expect(job.result?.relative_error).toBeLessThan(1e-9);
  });

  it('shows the order of a rule on the test function', async () => {
    const error = async (method: string, n: number) => {
      const job = await compute({ a: 0, b: 1, n, workers: 1, method, function: 'exp' });
      return job.result?.relative_error ?? NaN;
    };
    // halving the step divides the error by 2^order
    expect((await error('midpoint', 50)) / (await error('midpoint', 100))).toBeCloseTo(4, 1);
    expect((await error('simpson', 4)) / (await error('simpson', 8))).toBeCloseTo(16, 0);
  });

  it('refuses wrong parameters, a missing token and an unknown calculation', async () => {
    for (const change of [
      { workers: 3 },
      { n: 0 },
      { n: 1.5 },
      { a: 365 },
      { method: 'monte-carlo' },
      { extra: 1 },
      { function: 'exp', b: 1000 },
    ]) {
      contract.check('startCompute', await start({ ...year, ...change }).expect(422));
    }
    contract.check(
      'startCompute',
      await start(year).set('Content-Type', 'application/json').send('{').expect(400),
    );
    contract.check('startCompute', await http().post('/v1/compute').send(year).expect(401));
    contract.check('getCompute', await http().get('/v1/compute/none').set(auth).expect(404));
  });
});
