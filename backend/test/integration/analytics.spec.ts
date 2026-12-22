/** Lab 4 of DPC: the report routes of compute over a stand-in for spark-runner. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { startApp } from './api';
import { type Contract, loadContract } from './contract';

const AUTH = { Authorization: 'Bearer dev-token' };

jest.setTimeout(60_000);

describe('analytics', () => {
  let folder: string;
  let runner: Server;
  let app: NestExpressApplication;
  let contract: Contract;
  const jobs: { run: string; script: string; state: string; args: string[] }[] = [];

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'analytics-'));
    // the same protocol as analytics/runner.py
    runner = createServer((incoming, response) => {
      let body = '';
      incoming.on('data', (chunk: Buffer) => (body += chunk.toString()));
      incoming.on('end', () => {
        const answer = (status: number, content: object) => {
          response.writeHead(status, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(content));
        };
        if (incoming.method === 'GET') {
          answer(200, { jobs });
        } else if (jobs.some((job) => job.state === 'running')) {
          answer(409, { error: 'running' });
        } else {
          const { script, args } = JSON.parse(body) as { script: string; args: string[] };
          jobs.unshift({ run: `run-${jobs.length + 1}`, script, state: 'running', args });
          answer(202, jobs[0]!);
        }
      });
    });
    await new Promise<void>((resolve) => runner.listen(0, '127.0.0.1', resolve));
    app = await startApp({
      ROLE: 'compute',
      API_TOKEN: 'dev-token',
      ANALYTICS_DIR: folder,
      RUNNER_URL: `http://127.0.0.1:${(runner.address() as AddressInfo).port}`,
    });
    contract = loadContract('dpc.openapi.yaml');
  });

  afterAll(async () => {
    await app.close();
    runner.close();
    await rm(folder, { recursive: true });
  });

  const get = (path: string) => request(app.getHttpServer()).get(path).set(AUTH);
  const refresh = () => request(app.getHttpServer()).post('/v1/reports/main/refresh').set(AUTH);

  it('requires the token', async () => {
    for (const [operation, path] of [
      ['getReport', '/v1/reports/main'],
      ['getReportReference', '/v1/reports/main/reference'],
    ] as const) {
      const response = await request(app.getHttpServer()).get(path).expect(401);
      contract.check(operation, response);
    }
  });

  it('has no report and no data before anything ran', async () => {
    contract.check('getReport', await get('/v1/reports/main').expect(404));
    contract.check('getReportReference', await get('/v1/reports/main/reference').expect(503));
  });

  it('starts one job at a time and returns what the job published', async () => {
    const started = await refresh().expect(202);
    contract.check('refreshReport', started);
    expect(started.body).toEqual({ job: { run: 'run-1', state: 'running' } });
    expect(jobs[0]!.script).toBe('report.py');
    expect(jobs[0]!.args).toEqual(expect.arrayContaining(['/data/reports/main.json', '{run}']));
    contract.check('refreshReport', await refresh().expect(409));
    const working = await get('/v1/reports/main').expect(200);
    contract.check('getReport', working);
    expect(working.body).toMatchObject({ job: { state: 'running' }, result_run: null, rows: [] });

    await mkdir(join(folder, 'report'));
    await writeFile(
      join(folder, 'report', 'hotels.csv'),
      'hotel_id,name,city,currency,rooms\nh-a,A,X,UAH,10\n',
    );
    await writeFile(
      join(folder, 'report', 'history.csv'),
      'booking_id,hotel_id,room_type_id,check_in,nights,price_minor\nb-1,h-a,rt,2027-05-01,2,500\n',
    );
    const reference = await get('/v1/reports/main/reference').expect(200);
    contract.check('getReportReference', reference);
    const { rows } = reference.body as { rows: object[] };
    // the job publishes a file of the same shape
    await mkdir(join(folder, 'reports'));
    await writeFile(join(folder, 'reports', 'main.json'), JSON.stringify({ run: 'run-1', rows }));
    jobs[0]!.state = 'done';

    const done = await get('/v1/reports/main').expect(200);
    contract.check('getReport', done);
    expect(done.body).toEqual({ job: { run: 'run-1', state: 'done' }, result_run: 'run-1', rows });
  });
});
