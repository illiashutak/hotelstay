// Experiments of Web lab 4 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApi } from '../../frontend/lib/api.ts';

const NGINX = 'http://localhost:8080';
const GATEWAY = 'http://localhost:8090';
const LOGIN = { login: 'guest1', password: 'guest1-pass' }; // demo data of the stand
const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/web-lab4/', ROOT);
const PLACES = {
  publisher: '/faults/publisher_before_send',
  worker: '/faults/after_external_before_commit',
};
let api;
const faultLog = [];

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const round = (value) => Math.round(value * 10) / 10;
const compose = (args, env = {}) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
const sql = (query) =>
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-t', '-A'],
    ...['-v', 'ON_ERROR_STOP=1', '-c', query],
  ]).trim();

async function healthy(service) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const state = compose(['ps', '--format', '{{.Health}}', service]).trim();
    if (state === 'healthy') return;
    await sleep(400);
  }
  throw new Error(`${service} did not come back`);
}

/** Recreates the gateway with the given shares of refusals and temporary errors. */
async function gateway(reject, errors) {
  compose(['up', '-d', '--wait', 'external-sim'], {
    SIM_REJECT_SHARE: String(reject),
    SIM_ERROR_SHARE: String(errors),
  });
}

function createRoomType() {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  sql(`INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', 100);
       INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT '${id}', night::date, 100, 100, 100000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-05', '1 day') AS night`);
  return id;
}

async function start(room) {
  const booking = await api.book(
    { room_type_id: room, check_in: '2027-06-01', nights: 2 },
    randomUUID(),
  );
  const at = Date.now();
  const { operation } = await api.prepay(booking.id, randomUUID());
  return { bookingId: booking.id, operationId: operation.id, at, post_ms: Date.now() - at };
}

async function finish(job, seconds = 90) {
  for (let attempt = 0; attempt < seconds * 4; attempt += 1) {
    try {
      const { operation } = await api.operation(job.operationId);
      if (['succeeded', 'failed'].includes(operation.status)) {
        return { ...operation, took_s: round((Date.now() - job.at) / 1000) };
      }
    } catch {
      // nginx may answer 502 for a moment
    }
    await sleep(250);
  }
  throw new Error(`operation ${job.operationId} did not finish`);
}

/** Waits for the publisher to send what is left of one booking. */
async function published(bookingId) {
  const unpublished = () =>
    Number(
      sql(`SELECT count(*) FROM outbox WHERE entity_id = '${bookingId}' AND published_at IS NULL`),
    );
  for (let attempt = 0; attempt < 20 && unpublished() > 0; attempt += 1) await sleep(250);
  return unpublished();
}

/** Everything the outcome of one operation must agree with. */
async function evidence({ bookingId, operationId }) {
  const effects = await (await fetch(`${GATEWAY}/effects?key=${operationId}`)).json();
  const [booking, notifications, succeededEvents] = sql(
    `SELECT (SELECT status FROM booking WHERE id = '${bookingId}'),
            (SELECT string_agg(type, ' ') FROM notification
              WHERE data ->> 'operation_id' = '${operationId}'),
            (SELECT count(*) FROM outbox
              WHERE type = 'prepayment.succeeded' AND entity_id = '${bookingId}')`,
  ).split('|');
  return {
    booking,
    effects: effects.effects[operationId].effects,
    notifications,
    succeeded_events: Number(succeededEvents),
    unpublished_events: await published(bookingId),
  };
}

async function outcomes(count) {
  step(`${count} prepayments with the default gateway`);
  await gateway(0.2, 0.05);
  const room = createRoomType();
  const jobs = [];
  for (let i = 0; i < count; i += 1) jobs.push(await start(room));
  const results = await Promise.all(jobs.map(async (job) => ({ job, done: await finish(job) })));
  const rows = [];
  for (const { job, done } of results) {
    const found = await evidence(job);
    rows.push({ post_ms: job.post_ms, took_s: done.took_s, status: done.status, ...found });
  }
  const columns = Object.keys(rows[0]);
  save(
    'operations.csv',
    `${columns}\n${rows.map((row) => columns.map((c) => row[c]).join()).join('\n')}\n`,
  );
  const of = (status) => rows.filter((row) => row.status === status);
  const consistent = (row) =>
    row.status === 'succeeded'
      ? row.booking === 'confirmed' &&
        row.effects === 1 &&
        row.notifications === 'booking.confirmed' &&
        row.succeeded_events === 1
      : row.booking === 'held' &&
        row.effects === 0 &&
        row.notifications === 'prepayment.failed' &&
        row.succeeded_events === 0;
  const post = rows.map((row) => row.post_ms).sort((a, b) => a - b);
  return {
    operations: rows.length,
    succeeded: of('succeeded').length,
    failed: of('failed').length,
    post_ms: { median: post[Math.floor(post.length / 2)], max: post.at(-1) },
    finished_s: {
      min: Math.min(...rows.map((row) => row.took_s)),
      max: Math.max(...rows.map((row) => row.took_s)),
    },
    inconsistent: rows.filter((row) => !consistent(row)).length,
  };
}

const logs = (since, ...services) =>
  compose(['logs', '--no-log-prefix', '--since', since, ...services])
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

async function fault(service, rejectShare) {
  step(`${PLACES[service].split('/').at(-1)}, gateway refuses ${rejectShare * 100}%`);
  await gateway(rejectShare, 0);
  await healthy('publisher');
  await healthy('worker');
  const room = createRoomType();
  const since = new Date().toISOString();
  compose(['exec', '-T', service, 'touch', PLACES[service]]);
  const job = await start(room);
  await sleep(1500);
  // read without waiting for the publisher, which is down at this moment
  const meanwhile =
    service === 'publisher'
      ? (await (await fetch(`${GATEWAY}/effects?key=${job.operationId}`)).json()).effects
      : undefined;
  const done = await finish(job);
  const found = await evidence(job);
  await healthy(service);
  const lines = logs(since, 'publisher', 'worker', 'external-sim').filter(
    (line) =>
      ['fault.hit', 'event.published', 'operation.finished', 'sim.final', 'sim.repeat'].includes(
        line.message,
      ) ||
      (line.message === 'event.received' && line.type === 'prepayment.requested'),
  );
  faultLog.push(...lines.map((line) => ({ fault: service, rejectShare, ...line })));
  const count = (message) => lines.filter((line) => line.message === message).length;
  return {
    place: PLACES[service].split('/').at(-1),
    status: done.status,
    took_s: done.took_s,
    ...found,
    ...(meanwhile ? { effects_while_publisher_was_down: meanwhile[job.operationId].effects } : {}),
    fault_hits: count('fault.hit'),
    gateway_final: count('sim.final'),
    gateway_repeats: count('sim.repeat'),
    deliveries: lines.filter((line) => line.message === 'event.received').length,
  };
}

async function gatewayDown(seconds) {
  step(`gateway unavailable for ${seconds} s`);
  await gateway(0, 0);
  const room = createRoomType();
  const since = new Date().toISOString();
  await fetch(`${GATEWAY}/admin/unavailable?seconds=${seconds}`, { method: 'POST' });
  const job = await start(room);
  await sleep((seconds - 2) * 1000);
  const { operation } = await api.operation(job.operationId);
  const done = await finish(job);
  const retries = logs(since, 'worker').filter(
    (line) => line.level === 'warn' && line.message.includes(job.operationId),
  ).length;
  return {
    unavailable_s: seconds,
    status_before_return: operation.status,
    status: done.status,
    took_s: done.took_s,
    retries,
    ...(await evidence(job)),
  };
}

try {
  const login = await createApi(NGINX, undefined).login(LOGIN.login, LOGIN.password);
  api = createApi(NGINX, login.access_token);
  const summary = {
    outcomes: await outcomes(20),
    faults: [
      await fault('publisher', 0),
      await fault('publisher', 1),
      await fault('worker', 0),
      await fault('worker', 1),
    ],
    gateway_down: await gatewayDown(15),
  };
  summary.keys_with_duplicate_effects = (
    await (await fetch(`${GATEWAY}/effects`)).json()
  ).keys_with_duplicates.length;
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  save(
    'fault-log.jsonl',
    `${faultLog
      .sort((a, b) => a.time.localeCompare(b.time))
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );
  console.log(JSON.stringify(summary, null, 2));
} finally {
  for (const [service, place] of Object.entries(PLACES)) {
    compose(['exec', '-T', service, 'rm', '-f', place]);
  }
  compose(['up', '-d', '--wait', 'external-sim']);
  sql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));
}
