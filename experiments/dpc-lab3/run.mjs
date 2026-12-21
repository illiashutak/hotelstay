// Experiments of DPC lab 3 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab3/', ROOT);
const { Kafka, logLevel } = createRequire(new URL('backend/package.json', ROOT))('kafkajs');

const BASE = process.env.COMPUTE_URL ?? 'http://localhost:8000';
const HEADERS = {
  Authorization: `Bearer ${process.env.API_TOKEN ?? 'dev-token'}`,
  'Content-Type': 'application/json',
};
const TOPIC = 'channel-tasks';
const GROUP = 'channel-executors';
const FINAL = ['done', 'rejected', 'failed'];

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const csv = (rows) => `${Object.keys(rows[0])}\n${rows.map((r) => Object.values(r)).join('\n')}\n`;
const round = (value) => Math.round(value * 10) / 10;

const docker = (args, env = {}) =>
  execFileSync('docker', args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
const compose = (args, env) => docker(['compose', ...args], env);

const psql = (sql) =>
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-qAt'],
    ...['-v', 'ON_ERROR_STOP=1', '-c', sql],
  ]).trim();

const admin = new Kafka({ brokers: ['localhost:9094'], logLevel: logLevel.NOTHING }).admin();

/** Tasks published and not acknowledged by the executors. */
async function lag() {
  const ends = await admin.fetchTopicOffsets(TOPIC);
  const [group] = await admin.fetchOffsets({ groupId: GROUP, topics: [TOPIC] });
  return ends.reduce((total, { partition, high, low }) => {
    const committed = group.partitions.find((p) => p.partition === partition)?.offset ?? '-1';
    return total + Number(high) - Math.max(Number(committed), Number(low));
  }, 0);
}

const api = async (path, init) => fetch(`${BASE}${path}`, { headers: HEADERS, ...init });
const metrics = async () => (await api('/metrics')).json();
const request = async (id) => (await api(`/v1/channel-bookings/${id}`)).json();
const roomNight = async (id) => (await api(`/v1/room-night/${id}`)).json();

async function until(condition, what, seconds = 120) {
  for (let attempt = 0; attempt < seconds * 5; attempt += 1) {
    try {
      if (await condition()) return;
    } catch (error) {
      if (attempt > 50) throw error; // a container that is starting refuses connections
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function createRoomType(rooms) {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  psql(`INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', ${rooms});
     INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
     SELECT '${id}', night::date, ${rooms}, ${rooms}, 100000
       FROM generate_series('2027-06-01'::timestamp, '2027-06-05', '1 day') AS night;`);
  return id;
}

async function submit(roomTypeId) {
  const requestId = `lab-${randomUUID()}`;
  const response = await api('/v1/channel-bookings', {
    method: 'POST',
    body: JSON.stringify({
      request_id: requestId,
      room_type_id: roomTypeId,
      check_in: '2027-06-01',
      nights: 1,
    }),
  });
  await response.arrayBuffer();
  return { requestId, status: response.status };
}

const finished = async (ids) => {
  const states = await Promise.all(ids.map(async (id) => (await request(id)).state));
  return states.every((state) => FINAL.includes(state));
};
const idle = async () => {
  const m = await metrics();
  return m.queue_length === 0 && m.in_flight === 0 && (await lag()) === 0;
};

/** Restarts compute and the executors with the given settings and warms the whole path up. */
async function configure({ limit, callMs } = {}) {
  const env = {
    ...(limit && { IN_FLIGHT_LIMIT: String(limit) }),
    ...(callMs && { SLOW_CALL_MIN_MS: String(callMs), SLOW_CALL_MAX_MS: String(callMs) }),
  };
  compose(['up', '-d', '--wait', '--no-deps', '--force-recreate', 'compute', 'executor'], env);
  const room = createRoomType(10);
  let warm;
  await until(async () => (warm = await submit(room)).status === 202, 'compute');
  await until(() => finished([warm.requestId]), 'the first task');
  await until(idle, 'idle');
}

const logs = (since) =>
  compose(['logs', '--no-log-prefix', '--since', since, 'compute', 'executor'])
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .sort((a, b) => a.time.localeCompare(b.time));

/** O3.2: slow executors and a burst larger than the queue. */
async function slowdown(limit) {
  step(`slow executors, limit ${limit}`);
  await configure({ limit, callMs: 2000 });
  const room = createRoomType(1000);
  const before = (await metrics()).tasks_submitted;
  const started = performance.now();
  const sent = await Promise.all(Array.from({ length: 70 }, () => submit(room)));
  const rows = [];
  for (;;) {
    const m = await metrics();
    const row = {
      t_s: round((performance.now() - started) / 1000),
      queue_length: m.queue_length,
      in_flight: m.in_flight,
      tasks_submitted: m.tasks_submitted - before,
      broker_lag: await lag(),
    };
    rows.push(row);
    if (row.queue_length === 0 && row.in_flight === 0 && row.broker_lag === 0) break;
    await sleep(500);
  }
  const seconds = rows.at(-1).t_s;
  save(`slowdown-limit-${limit}.csv`, csv(rows));
  const accepted = sent.filter((s) => s.status === 202).length;
  const max = (name) => Math.max(...rows.map((row) => row[name]));
  return {
    in_flight_limit: limit,
    requests: sent.length,
    accepted,
    refused_429: sent.filter((s) => s.status === 429).length,
    max_queue_length: max('queue_length'),
    max_in_flight: max('in_flight'),
    max_broker_lag: max('broker_lag'),
    seconds,
    per_second: round(accepted / seconds),
  };
}

/** O3.4: the executor dies after the effect is recorded and before the task is acknowledged. */
async function faultAfterEffect(rounds) {
  await configure();
  const room = createRoomType(100);
  const rows = [];
  for (let n = 1; n <= rounds; n += 1) {
    step(`fault after the effect, round ${n}`);
    await until(idle, 'idle');
    const since = new Date().toISOString();
    compose(['exec', '-T', 'compute', 'touch', '/faults/after_effect_before_ack']);
    const { requestId } = await submit(room);
    let lines;
    await until(() => {
      lines = logs(since);
      return lines.some((l) => l.message === 'task.done' && l.request_id === requestId);
    }, 'the repeated execution');
    const hit = lines.find((l) => l.message === 'fault.hit');
    const starts = lines.filter((l) => l.message === 'task.started' && l.request_id === requestId);
    const effects = lines.filter(
      (l) => l.message.startsWith('effect.') && l.request_id === requestId,
    );
    rows.push({
      round: n,
      executions: starts.length,
      effects: effects.map((l) => l.message.slice('effect.'.length)).join(' then '),
      deliveries: effects.at(-1).deliveries,
      redelivered_after_s: round((Date.parse(starts.at(-1).time) - Date.parse(hit.time)) / 1000),
      other_node: starts.at(-1).instance !== hit.instance,
      bookings: Number(
        psql(`SELECT count(*) FROM channel_booking WHERE request_id = '${requestId}'`),
      ),
      state: (await request(requestId)).state,
      invariant_ok: (await roomNight(room)).invariant_ok,
    });
    // Docker restarts the dead executor; the next round needs both
    compose(['up', '-d', '--wait', '--no-deps', '--no-recreate', 'executor']);
    if (n === 1) {
      save(
        'fault-log.jsonl',
        lines
          .filter((l) => l.request_id === requestId || l.message === 'fault.hit')
          .filter((l) => l.message !== 'request')
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
    }
  }
  save('fault.csv', csv(rows));
  return rows;
}

/** O3.1: one executor is killed while it makes the slow calls. */
async function killedExecutor() {
  step('killed executor');
  await configure({ callMs: 5000 });
  const room = createRoomType(100);
  const since = new Date().toISOString();
  const sent = await Promise.all(Array.from({ length: 8 }, () => submit(room)));
  const ids = sent.map((s) => s.requestId);
  const [victim, survivor] = compose(['ps', '-q', 'executor']).trim().split('\n');
  const name = (id) => `executor-${docker(['inspect', '-f', '{{.Config.Hostname}}', id]).trim()}`;
  const victimName = name(victim);
  await until(
    () => logs(since).some((l) => l.message === 'task.started' && l.instance === victimName),
    'a task on the node to kill',
  );
  await sleep(1000); // the calls take 5 s: let the node take all it can
  docker(['kill', victim]);
  const killed = Date.now();
  await until(() => finished(ids), 'all requests');
  const seconds = round((Date.now() - killed) / 1000);
  await until(idle, 'idle');
  const lines = logs(since);
  const by = (message, instance) =>
    new Set(
      lines
        .filter((l) => l.message === message && (!instance || l.instance === instance))
        .map((l) => l.request_id),
    );
  const onVictim = [...by('task.started', victimName)];
  const doneByVictim = by('task.done', victimName);
  const moved = onVictim.filter((id) => !doneByVictim.has(id));
  const result = {
    requests: ids.length,
    started_on_killed_node: onVictim.length,
    unfinished_on_killed_node: moved.length,
    of_them_done_by_the_other: moved.filter((id) => by('task.done', name(survivor)).has(id)).length,
    all_done_after_kill_s: seconds,
    done: (await Promise.all(ids.map(request))).filter((r) => r.state === 'done').length,
    bookings: Number(psql(`SELECT count(*) FROM channel_booking WHERE room_type_id = '${room}'`)),
    invariant_ok: (await roomNight(room)).invariant_ok,
  };
  compose(['up', '-d', '--wait', '--no-deps', 'executor']);
  return result;
}

await admin.connect();
try {
  const summary = {
    environment: {
      cpu: os.cpus()[0].model,
      node: process.version,
      docker: docker(['version', '-f', '{{.Server.Version}}']).trim(),
    },
    slowdown: [await slowdown(8), await slowdown(1000)],
    fault_after_effect: await faultAfterEffect(5),
    killed_executor: await killedExecutor(),
  };
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  compose(['exec', '-T', 'compute', 'rm', '-f', '/faults/after_effect_before_ack']);
  compose(['up', '-d', '--wait', '--no-deps', '--force-recreate', 'compute', 'executor']);
  psql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));
  await admin.disconnect();
}
