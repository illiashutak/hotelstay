export const ROLES = ['api', 'compute'] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  role: Role;
  /** Name of this process in logs and in GET /health. */
  instance: string;
  port: number;
  /** Required by the api role. */
  databaseUrl: string;
  /** How long an unpaid booking keeps its rooms. */
  holdTtlSeconds: number;
  /** The only foreign origin whose pages may call the Web API from a browser. */
  clientOrigin: string;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function isRole(value: string | undefined): value is Role {
  return ROLES.some((role) => role === value);
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const role = env['ROLE'];
  if (!isRole(role)) {
    throw new Error(`ROLE must be one of ${ROLES.join(', ')}, got '${role ?? ''}'`);
  }
  const port = Number(env['PORT'] ?? 8000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a port number, got '${env['PORT'] ?? ''}'`);
  }
  const databaseUrl = env['DATABASE_URL'] ?? '';
  if (role === 'api' && !databaseUrl) {
    throw new Error('DATABASE_URL is required by the api role');
  }
  const holdTtlSeconds = Number(env['HOLD_TTL_SECONDS'] || 1800);
  if (!Number.isInteger(holdTtlSeconds) || holdTtlSeconds < 1) {
    throw new Error(`HOLD_TTL_SECONDS must be a positive number of seconds`);
  }
  return {
    role,
    port,
    instance: env['INSTANCE'] || role,
    databaseUrl,
    holdTtlSeconds,
    clientOrigin: env['CLIENT_ORIGIN'] || 'http://localhost:8081',
  };
}
