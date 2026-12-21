import { Controller, Get } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { ChannelStore } from '../../src/channels/channel-store';
import { loadConfig } from '../../src/platform/config';
import { configureApp } from '../../src/platform/configure-app';
import { JsonLogger } from '../../src/platform/json-logger';
import { rootModule } from '../../src/roles/root-module';

@Controller()
class FailingController {
  @Get('fail/:id')
  fail(): never {
    throw new Error('secret internal detail');
  }
}

describe.each(['api', 'compute'] as const)('HTTP platform of the %s role', (role) => {
  let app: NestExpressApplication;
  const server = () => app.getHttpServer() as App;
  let lines: string[];
  const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const requests = () => logged().filter((entry) => entry['message'] === 'request');

  beforeAll(async () => {
    // the pool connects only on the first query, and these tests make none
    const config = loadConfig({
      ROLE: role,
      INSTANCE: 'test-1',
      DATABASE_URL: 'postgresql://unused',
      API_TOKEN: 'unused',
    });
    const module = await Test.createTestingModule({
      imports: [rootModule(config)],
      controllers: [FailingController],
    })
      // compute looks for interrupted requests when it starts
      .overrideProvider(ChannelStore)
      .useValue({ failInterrupted: () => Promise.resolve(0) })
      .overrideProvider(JsonLogger)
      .useValue(new JsonLogger('test-1', (line) => lines.push(line)))
      .compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    configureApp(app);
    await app.init();
  });

  beforeEach(() => {
    lines = [];
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers GET /health with the instance name', async () => {
    const response = await request(server()).get('/health').expect(200);
    expect(response.body).toEqual({ status: 'ok', instance: 'test-1' });
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps a well-formed incoming X-Request-ID and replaces a malformed one', async () => {
    const kept = await request(server()).get('/health').set('X-Request-ID', 'abc-123');
    expect(kept.headers['x-request-id']).toBe('abc-123');
    const replaced = await request(server()).get('/health').set('X-Request-ID', 'a b');
    expect(replaced.headers['x-request-id']).not.toBe('a b');
  });

  it('logs time, instance, route template, status and duration', async () => {
    await request(server()).get('/fail/42?token=top-secret');
    const [entry] = requests();
    expect(entry).toMatchObject({ instance: 'test-1', route: '/fail/:id', status: 500 });
    expect(typeof entry?.['time']).toBe('string');
    expect(typeof entry?.['duration_ms']).toBe('number');
  });

  it('does not log credentials or query strings', async () => {
    await request(server())
      .post('/health?ticket=query-secret')
      .set('Authorization', 'Bearer header-secret')
      .send({ password: 'body-secret' });
    expect(requests()).toHaveLength(1);
    expect(lines.join('')).not.toMatch(/query-secret|header-secret|body-secret/);
  });

  it('reports an unknown route as Problem Details', async () => {
    const response = await request(server()).get('/nope').expect(404);
    expect(response.type).toBe('application/problem+json');
    expect(JSON.parse(response.text)).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      instance: '/nope',
    });
    expect(requests()[0]).toMatchObject({ route: 'unmatched', status: 404 });
  });

  it('answers 400 to broken JSON and still logs the request', async () => {
    const response = await request(server())
      .post('/health')
      .set('Content-Type', 'application/json')
      .send('{"broken')
      .expect(400);
    expect(response.type).toBe('application/problem+json');
    expect(response.headers['x-request-id']).toBeDefined();
    expect(requests()[0]).toMatchObject({ status: 400 });
  });

  it('hides the cause of an unexpected error from the client', async () => {
    const response = await request(server()).get('/fail/1').expect(500);
    expect(response.text).not.toContain('secret internal detail');
    expect(lines.join('')).toContain('secret internal detail');
  });
});
