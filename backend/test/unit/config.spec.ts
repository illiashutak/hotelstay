import { loadConfig } from '../../src/platform/config';

describe('loadConfig', () => {
  it('names the instance after the role by default', () => {
    expect(loadConfig({ ROLE: 'compute' })).toEqual({
      role: 'compute',
      instance: 'compute',
      port: 8000,
    });
  });

  it('takes the instance name and port from the environment', () => {
    expect(loadConfig({ ROLE: 'api', INSTANCE: 'app-b', PORT: '9000' })).toEqual({
      role: 'api',
      instance: 'app-b',
      port: 9000,
    });
  });

  it.each([{}, { ROLE: 'unknown' }, { ROLE: 'api', PORT: 'x' }, { ROLE: 'api', PORT: '0' }])(
    'refuses to start with %j',
    (env) => {
      expect(() => loadConfig(env)).toThrow();
    },
  );
});
