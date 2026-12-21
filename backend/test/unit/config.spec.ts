import { loadConfig } from '../../src/platform/config';

describe('loadConfig', () => {
  it('names the instance after the role by default', () => {
    expect(loadConfig({ ROLE: 'compute' })).toMatchObject({
      role: 'compute',
      instance: 'compute',
      port: 8000,
      holdTtlSeconds: 1800,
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

  it.each([
    {},
    { ROLE: 'unknown' },
    { ROLE: 'compute', PORT: 'x' },
    { ROLE: 'compute', PORT: '0' },
    { ROLE: 'compute', HOLD_TTL_SECONDS: '-1' },
    { ROLE: 'api' },
  ])('refuses to start with %j', (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});
