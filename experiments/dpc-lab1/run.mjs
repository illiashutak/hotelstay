// Experiments of DPC lab 1 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.COMPUTE_URL ?? 'http://localhost:8000';
const HEADERS = {
  Authorization: `Bearer ${process.env.API_TOKEN ?? 'dev-token'}`,
  'Content-Type': 'application/json',
};
const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab1/', ROOT);
const FINAL = ['done', 'rejected', 'failed'];

const step = (name) => console.error(`-- ${name}`);

const compose = (args, env = {}) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();

const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const csv = (rows) => `${Object.keys(rows[0])}\n${rows.map((r) => Object.values(r)).join('\n')}\n`;
const round = (value) => Math.round(value * 10) / 10;

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (q) => round(sorted[Math.ceil((q / 100) * sorted.length) - 1]);
  return { count: sorted.length, p50: rank(50), p95: rank(95), p99: rank(99), max: rank(100) };
}

/**
 * Starts compute in the wanted resource mode and warms it up with a first request. Lab 1 studies
 * the pool inside compute, hence EXECUTION=local; `undefined` leaves the default of the stand.
 */
async function restartCompute(mode, execution = 'local') {
  compose(['up', '-d', '--wait', '--force-recreate', '--no-deps', 'compute'], {
    RESOURCE_MODE: mode,
    ...(execution && { EXECUTION: execution }),
  });
  // connections kept open to the previous container are dead: retry until one answers
  for (let attempt = 1; ; attempt += 1) {
    try {
      await (await fetch(`${BASE}/v1/room-night/rt-suite`, { headers: HEADERS })).json();
      return;
    } catch (error) {
      if (attempt === 20) throw error;
      await sleep(200);
    }
  }
}

/** A room type used by one run only, so runs do not disturb each other or the demo data. */
function createRoomType(rooms) {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-v', 'ON_ERROR_STOP=1'],
    '-c',
    `INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', ${rooms});
     INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
     SELECT '${id}', night::date, ${rooms}, ${rooms}, 100000
       FROM generate_series('2027-06-01'::timestamp, '2027-06-05', '1 day') AS night;`,
  ]);
  return id;
}

async function submit(roomTypeId) {
  const requestId = `lab-${randomUUID()}`;
  const started = performance.now();
  const response = await fetch(`${BASE}/v1/channel-bookings`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      request_id: requestId,
      room_type_id: roomTypeId,
      check_in: '2027-06-01',
      nights: 1,
    }),
  });
  await response.arrayBuffer();
  return { requestId, status: response.status, latencyMs: performance.now() - started };
}

/** Polls a request until its final state; the first such answer marks the delivery. */
async function result(requestId) {
  for (;;) {
    const response = await fetch(`${BASE}/v1/channel-bookings/${requestId}`, { headers: HEADERS });
    const body = await response.json();
    if (FINAL.includes(body.state)) {
      return body;
    }
    await sleep(200);
  }
}

const roomNight = async (id) =>
  (await fetch(`${BASE}/v1/room-night/${id}`, { headers: HEADERS })).json();

async function idle() {
  for (;;) {
    const metrics = await (await fetch(`${BASE}/metrics`)).json();
    if (metrics.queue_length === 0 && metrics.in_flight === 0) {
      return metrics;
    }
    await sleep(200);
  }
}

async function overload({ clients, seconds }) {
  step('overload');
  await restartCompute('locked');
  const room = createRoomType(10_000);
  const statuses = {};
  const health = [];
  const queue = [];
  const start = performance.now();
  const running = () => performance.now() - start < seconds * 1000;

  const client = async () => {
    while (running()) {
      const { status } = await submit(room);
      statuses[status] = (statuses[status] ?? 0) + 1;
      if (status === 429) {
        await sleep(50);
      }
    }
  };
  const probe = async () => {
    while (running()) {
      const sent = performance.now();
      await (await fetch(`${BASE}/health`)).arrayBuffer();
      const latency = performance.now() - sent;
      const metrics = await (await fetch(`${BASE}/metrics`)).json();
      health.push({ t_s: round((sent - start) / 1000), health_ms: round(latency) });
      queue.push(metrics.queue_length);
      await sleep(100);
    }
  };
  await Promise.all([probe(), ...Array.from({ length: clients }, client)]);
  const after = await idle();

  save('overload-health.csv', csv(health));
  return {
    clients,
    seconds,
    statuses,
    max_queue_length: Math.max(...queue),
    health_ms: percentiles(health.map((row) => row.health_ms)),
    accepted_completion_ms: after.completion_ms,
  };
}

async function invariant(mode, { rooms, requests }) {
  step(`invariant, ${mode}`);
  await restartCompute(mode);
  const room = createRoomType(rooms);
  const sent = await Promise.all(Array.from({ length: requests }, () => submit(room)));
  const results = await Promise.all(sent.map((s) => result(s.requestId)));
  const state = await roomNight(room);
  return {
    mode,
    rooms,
    requests,
    done: results.filter((r) => r.state === 'done').length,
    rejected: results.filter((r) => r.state === 'rejected').length,
    failed: results.filter((r) => r.state === 'failed').length,
    available: state.nights[0].available,
    booked: state.nights[0].booked,
    invariant_ok: state.invariant_ok,
  };
}

async function timings({ requests }) {
  step('timings');
  await restartCompute('locked');
  const room = createRoomType(requests);
  const rows = await Promise.all(
    Array.from({ length: requests }, async () => {
      const { requestId, latencyMs } = await submit(room);
      const body = await result(requestId);
      const marks = ['received', 'started', 'finished', 'delivered'].map((k) =>
        BigInt(body.marks[k]),
      );
      return {
        received: marks[0],
        ordered: marks.every((mark, i) => i === 0 || marks[i - 1] <= mark),
        post_ms: round(latencyMs),
        queue_wait_ms: round(body.timings_ms.queue_wait),
        processing_ms: round(body.timings_ms.processing),
        delivery_wait_ms: round(body.timings_ms.delivery_wait),
        completion_ms: round(body.timings_ms.queue_wait + body.timings_ms.processing),
      };
    }),
  );
  rows.sort((a, b) => (a.received < b.received ? -1 : 1));
  const table = rows.map((row, i) => {
    const values = { ...row };
    delete values.received;
    return { n: i + 1, ...values };
  });
  save('timings.csv', csv(table));
  const column = (name) => percentiles(table.map((row) => row[name]));
  return {
    requests,
    marks_in_order: table.every((row) => row.ordered),
    post_ms: column('post_ms'),
    queue_wait_ms: column('queue_wait_ms'),
    processing_ms: column('processing_ms'),
    delivery_wait_ms: column('delivery_wait_ms'),
    completion_ms: column('completion_ms'),
  };
}

try {
  const summary = {
    environment: {
      cpu: os.cpus()[0].model,
      host_cores: os.cpus().length,
      node: process.version,
      docker: execFileSync('docker', ['version', '-f', '{{.Server.Version}}']).toString().trim(),
    },
    overload: await overload({ clients: 60, seconds: 20 }),
    invariant: [
      await invariant('unsafe', { rooms: 5, requests: 40 }),
      await invariant('locked', { rooms: 5, requests: 40 }),
    ],
    timings: await timings({ requests: 40 }),
  };
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await restartCompute('locked', null);
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-v', 'ON_ERROR_STOP=1'],
    '-c',
    readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'),
  ]);
}
