import { loadConfig } from '../../src/platform/config';

describe('loadConfig', () => {
  it('names the instance after the role by default', () => {
    const env = { ROLE: 'compute', DATABASE_URL: 'postgresql://db', API_TOKEN: 't' };
    expect(loadConfig(env)).toMatchObject({
      role: 'compute',
      instance: 'compute',
      port: 8000,
      holdTtlSeconds: 1800,
      queueCapacity: 50,
      workers: 4,
      resourceMode: 'locked',
      slowCallMinMs: 200,
      slowCallMaxMs: 900,
    });
  });

  it('takes the instance name and port from the environment', () => {
    const env = { ROLE: 'api', INSTANCE: 'app-b', PORT: '9000', DATABASE_URL: 'postgresql://db' };
    expect(loadConfig(env)).toMatchObject({
      role: 'api',
      instance: 'app-b',
      port: 9000,
    });
  });

  const valid = { ROLE: 'compute', DATABASE_URL: 'postgresql://db', API_TOKEN: 't' };

  it.each([
    {},
    { ...valid, ROLE: 'unknown' },
    { ...valid, PORT: 'x' },
    { ...valid, PORT: '0' },
    { ...valid, HOLD_TTL_SECONDS: '-1' },
    { ...valid, DATABASE_URL: '' },
    { ...valid, API_TOKEN: '' },
    { ...valid, WORKERS: '0' },
    { ...valid, RESOURCE_MODE: 'off' },
    { ...valid, SLOW_CALL_MIN_MS: '500', SLOW_CALL_MAX_MS: '100' },
  ])('refuses to start with %j', (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});
