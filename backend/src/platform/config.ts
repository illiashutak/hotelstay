import { hostname } from 'node:os';

export const ROLES = [
  'api',
  'compute',
  'executor',
  'publisher',
  'worker',
  'simulator',
  'gateway',
  'coordinator',
] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  role: Role;
  /** Name of this process in logs and in GET /health. */
  instance: string;
  port: number;
  /** Required by every role that keeps state: all but executor and simulator. */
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
  /** Who processes accepted requests: the pool inside compute (lab 1) or executor nodes (lab 3). */
  execution: 'local' | 'tasks';
  /** Tasks that may be unfinished at once; the rest wait in the queue. */
  inFlightLimit: number;
  /** Brokers, `host:port` separated by commas. */
  kafkaBootstrap: string;
  tasksTopic: string;
  executorsGroup: string;
  /** Where the executors send the effect. */
  computeUrl: string;
  /** The topic of the outbox events and the group of the handler of prepayments. */
  eventsTopic: string;
  /** Notifications for the gateways; every gateway reads all of it. */
  notificationsTopic: string;
  workerGroup: string;
  /** Analytics: the job runner, the shared volume of Spark and the stream that fills the panel. */
  runnerUrl: string;
  analyticsDir: string;
  stayTopic: string;
  streamName: string;
  watermarkMinutes: number;
  /** The role of the room allocator: etcd, the lease and the check of the resource. */
  etcdUrl: string;
  leaseTtlSeconds: number;
  /** `off` removes the generation check of the resource, for the experiment of item O6.3 only. */
  fencing: 'on' | 'off';
  /** After SIGTERM: how long requests are still served, then how long started ones may run. */
  shutdownDrainMs: number;
  shutdownTimeoutMs: number;
  /** Pause of the publisher when the outbox is empty. */
  outboxPollMs: number;
  /** The payment gateway and the longest wait for one answer of it. */
  gatewayUrl: string;
  gatewayTimeoutMs: number;
  simulator: SimulatorSettings;
  /** Duration of the simulated confirmation in the sales channel. */
  slowCallMinMs: number;
  slowCallMaxMs: number;
}

/** Behaviour of the payment gateway simulator (role simulator). */
export interface SimulatorSettings {
  delayMinMs: number;
  delayMaxMs: number;
  /** Share of final refusals and of temporary 503 answers. */
  rejectShare: number;
  errorShare: number;
  rejectReasons: string[];
  /** Makes outcomes and delays reproducible; empty means random. */
  seed: string;
  /** Final results survive a restart when set. */
  stateFile: string;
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
  if (!databaseUrl && role !== 'executor' && role !== 'simulator' && role !== 'coordinator') {
    throw new Error(`DATABASE_URL is required by the ${role} role`);
  }
  const apiToken = env['API_TOKEN'] ?? '';
  if (['compute', 'executor', 'coordinator'].includes(role) && !apiToken) {
    throw new Error(`API_TOKEN is required by the ${role} role`);
  }
  const execution = env['EXECUTION'] || 'local';
  if (execution !== 'local' && execution !== 'tasks') {
    throw new Error(`EXECUTION must be local or tasks, got '${execution}'`);
  }
  const kafkaBootstrap = env['KAFKA_BOOTSTRAP'] ?? '';
  const usesKafka =
    ['executor', 'publisher', 'worker', 'gateway'].includes(role) ||
    (role === 'compute' && execution === 'tasks');
  if (!kafkaBootstrap && usesKafka) {
    throw new Error(`KAFKA_BOOTSTRAP is required by the ${role} role`);
  }
  const computeUrl = env['COMPUTE_URL'] ?? '';
  if ((role === 'executor' || role === 'coordinator') && !computeUrl) {
    throw new Error(`COMPUTE_URL is required by the ${role} role`);
  }
  const gatewayUrl = env['GATEWAY_URL'] ?? '';
  if (role === 'worker' && !gatewayUrl) {
    throw new Error('GATEWAY_URL is required by the worker role');
  }
  const share = (name: string, fallback: number) => {
    const value = Number(env[name] || fallback);
    if (!(value >= 0 && value <= 1)) {
      throw new Error(`${name} must be a number from 0 to 1, got '${env[name] ?? ''}'`);
    }
    return value;
  };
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
  const fencing = env['FENCING'] || 'on';
  if (fencing !== 'on' && fencing !== 'off') {
    throw new Error(`FENCING must be on or off, got '${fencing}'`);
  }
  const slowCallMinMs = integer('SLOW_CALL_MIN_MS', 200, 0);
  const delay = /^([0-9]+)(?:-([0-9]+))?$/.exec(env['SIM_DELAY_MS'] || '2000-8000');
  const [delayMinMs, delayMaxMs] = [Number(delay?.[1]), Number(delay?.[2] ?? delay?.[1])];
  if (!(delayMaxMs >= delayMinMs)) {
    throw new Error(`SIM_DELAY_MS must be like 500 or 2000-8000, got '${env['SIM_DELAY_MS']}'`);
  }
  return {
    role,
    port,
    // replicas of the executor are told apart by their container
    instance: env['INSTANCE'] || (role === 'executor' ? `executor-${hostname()}` : role),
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
    execution,
    inFlightLimit: integer('IN_FLIGHT_LIMIT', 8, 1),
    kafkaBootstrap,
    tasksTopic: env['TASKS_TOPIC'] || 'channel-tasks',
    executorsGroup: env['EXECUTORS_GROUP'] || 'channel-executors',
    computeUrl,
    eventsTopic: env['EVENTS_TOPIC'] || 'domain-events',
    notificationsTopic: env['NOTIFICATIONS_TOPIC'] || 'notifications',
    workerGroup: env['WORKER_GROUP'] || 'worker',
    runnerUrl: env['RUNNER_URL'] || 'http://localhost:8010',
    analyticsDir: env['ANALYTICS_DIR'] || '/data',
    stayTopic: env['STAY_TOPIC'] || 'stay-events',
    streamName: env['STREAM_NAME'] || 'main',
    watermarkMinutes: Number(env['WATERMARK_MINUTES'] || 15),
    etcdUrl: env['ETCD_URL'] || 'http://localhost:2379',
    // the manual allows at most 5 seconds
    leaseTtlSeconds: integer('LEASE_TTL_S', 5, 1),
    fencing,
    shutdownDrainMs: integer('SHUTDOWN_DRAIN_MS', 0, 0),
    shutdownTimeoutMs: integer('SHUTDOWN_TIMEOUT_MS', 10_000, 100),
    outboxPollMs: integer('OUTBOX_POLL_MS', 500, 10),
    gatewayUrl,
    gatewayTimeoutMs: integer('GATEWAY_TIMEOUT_MS', 10_000, 100),
    simulator: {
      delayMinMs,
      delayMaxMs,
      rejectShare: share('SIM_REJECT_SHARE', 0.2),
      errorShare: share('SIM_ERROR_SHARE', 0.05),
      rejectReasons: (env['SIM_REJECT_REASONS'] || 'відхилено банком|недостатньо коштів')
        .split('|')
        .filter(Boolean),
      seed: env['SIM_SEED'] ?? '',
      stateFile: env['SIM_STATE_FILE'] ?? '',
    },
    slowCallMinMs,
    slowCallMaxMs: integer('SLOW_CALL_MAX_MS', 900, slowCallMinMs),
  };
}
