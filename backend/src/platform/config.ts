export const ROLES = ['api', 'compute'] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  role: Role;
  /** Name of this process in logs and in GET /health. */
  instance: string;
  port: number;
  /** Required by the api and compute roles. */
  databaseUrl: string;
  /** How long an unpaid booking keeps its rooms. */
  holdTtlSeconds: number;
  sessionTtlSeconds: number;
  /** How long the result of an Idempotency-Key is kept. */
  idempotencyTtlSeconds: number;
  idempotencyCleanupSeconds: number;
  /** Controlled failures are possible only with FAULTS=on. */
  faults: boolean;
  faultDir: string;
  /** The only foreign origin whose pages may call the Web API from a browser. */
  clientOrigin: string;
  /** Bearer token of the /v1 routes of compute. */
  apiToken: string;
  /** Channel requests that may wait for a worker. */
  queueCapacity: number;
  workers: number;
  /** `unsafe` removes the protection of the resource, for the experiment of item O1.4 only. */
  resourceMode: 'locked' | 'unsafe';
  /** Duration of the simulated confirmation in the sales channel. */
  slowCallMinMs: number;
  slowCallMaxMs: number;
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
  if (!databaseUrl) {
    throw new Error(`DATABASE_URL is required by the ${role} role`);
  }
  const apiToken = env['API_TOKEN'] ?? '';
  if (role === 'compute' && !apiToken) {
    throw new Error('API_TOKEN is required by the compute role');
  }
  const integer = (name: string, fallback: number, min: number) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < min) {
      throw new Error(`${name} must be an integer not less than ${min}, got '${env[name] ?? ''}'`);
    }
    return value;
  };
  const resourceMode = env['RESOURCE_MODE'] || 'locked';
  if (resourceMode !== 'locked' && resourceMode !== 'unsafe') {
    throw new Error(`RESOURCE_MODE must be locked or unsafe, got '${resourceMode}'`);
  }
  const slowCallMinMs = integer('SLOW_CALL_MIN_MS', 200, 0);
  return {
    role,
    port,
    instance: env['INSTANCE'] || role,
    databaseUrl,
    holdTtlSeconds: integer('HOLD_TTL_SECONDS', 1800, 1),
    sessionTtlSeconds: integer('SESSION_TTL_SECONDS', 28_800, 1),
    idempotencyTtlSeconds: integer('IDEMPOTENCY_TTL_SECONDS', 86_400, 1),
    idempotencyCleanupSeconds: integer('IDEMPOTENCY_CLEANUP_SECONDS', 60, 1),
    faults: env['FAULTS'] === 'on',
    faultDir: env['FAULT_DIR'] || '/faults',
    clientOrigin: env['CLIENT_ORIGIN'] || 'http://localhost:8081',
    apiToken,
    queueCapacity: integer('QUEUE_CAPACITY', 50, 1),
    workers: integer('WORKERS', 4, 1),
    resourceMode,
    slowCallMinMs,
    slowCallMaxMs: integer('SLOW_CALL_MAX_MS', 900, slowCallMinMs),
  };
}
