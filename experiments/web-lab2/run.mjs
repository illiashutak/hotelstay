// Experiments of Web lab 2 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApi } from '../../frontend/lib/api.ts';
import { DEFAULT_POLICY } from '../../frontend/lib/retry.ts';

const NGINX = 'http://localhost:8080';
const INSTANCES = ['http://localhost:8001', 'http://localhost:8002'];
const LOGIN = { login: 'guest1', password: 'guest1-pass' }; // demo data of the stand
let token;
const FAULT = '/faults/after_commit_before_response';
const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/web-lab2/', ROOT);

const step = (name) => console.error(`-- ${name}`);
const compose = (...args) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
const sql = (query) =>
  compose(
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-t', '-A', '-F', ','],
    ...['-v', 'ON_ERROR_STOP=1', '-c', query],
  )
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(','));
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);

function createRoomType(rooms) {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  sql(`INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', ${rooms});
       INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT '${id}', night::date, ${rooms}, ${rooms}, 100000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-05', '1 day') AS night`);
  return id;
}

/** Per night: rooms taken from the counter and bookings that hold the night. */
function nights(roomTypeId) {
  return sql(`SELECT n.night, n.rooms - n.available,
                     (SELECT count(*) FROM booking b
                       WHERE b.room_type_id = n.room_type_id AND b.status IN ('held', 'confirmed')
                         AND n.night >= b.check_in AND n.night < b.check_in + b.nights)
                FROM room_night n WHERE n.room_type_id = '${roomTypeId}' ORDER BY n.night`).map(
    ([night, taken, booked]) => ({ night, taken: Number(taken), booked: Number(booked) }),
  );
}

async function post(base, body, key) {
  const response = await fetch(`${base}/v1/bookings`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function healthy(base) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // the process is restarting
    }
    await sleep(200);
  }
  throw new Error(`${base} did not come back`);
}

async function lastRoom({ rounds, requests }) {
  step('overlapping dates on the last room');
  const total = { rounds, requests_per_round: requests, statuses: {}, nights_overbooked: 0 };
  let partial = 0;
  const table = [
    'round,booked_requests,refused,max_booked_per_night,nights_taken,nights_of_bookings',
  ];
  for (let round = 1; round <= rounds; round += 1) {
    const room = createRoomType(1);
    const answers = await Promise.all(
      Array.from({ length: requests }, (_, i) => {
        const stay = { check_in: `2027-06-0${1 + (i % 3)}`, nights: 1 + (Math.floor(i / 3) % 3) };
        return post(INSTANCES[i % 2], { room_type_id: room, ...stay }, randomUUID());
      }),
    );
    for (const { status } of answers) total.statuses[status] = (total.statuses[status] ?? 0) + 1;
    const state = nights(room);
    const wanted = answers
      .filter((answer) => answer.status === 201)
      .reduce((sum, answer) => sum + answer.body.nights, 0);
    const taken = state.reduce((sum, night) => sum + night.taken, 0);
    total.nights_overbooked += state.filter((night) => night.booked > 1).length;
    if (taken !== wanted || state.some((night) => night.taken !== night.booked)) partial += 1;
    const done = answers.filter((answer) => answer.status === 201).length;
    table.push(
      [round, done, requests - done, Math.max(...state.map((n) => n.booked)), taken, wanted].join(),
    );
  }
  save('last-room.csv', `${table.join('\n')}\n`);
  return { ...total, rounds_with_partial_booking: partial };
}

const stored = (room, key) => {
  const [[bookings, keys]] = sql(
    `SELECT (SELECT count(*) FROM booking WHERE room_type_id = '${room}'),
            (SELECT count(*) FROM idempotency_key WHERE key = '${key}')`,
  );
  return { bookings: Number(bookings), keys: Number(keys), nights: nights(room).slice(0, 2) };
};

const faultLines = (since) =>
  compose('logs', '--no-log-prefix', '--since', since, 'app-a', 'app-b')
    .split('\n')
    .filter((line) => line.includes('fault.hit') || line.includes('idempotent replay'))
    .map((line) => JSON.parse(line))
    .map(({ instance, message, place }) => ({ instance, message, place }));

async function lostResponse() {
  step('lost response');
  const since = new Date().toISOString();
  const room = createRoomType(2);
  const body = { room_type_id: room, check_in: '2027-06-01', nights: 2 };
  const key = randomUUID();
  compose('exec', '-T', 'app-a', 'touch', FAULT);
  let first;
  try {
    first = `HTTP ${(await post(INSTANCES[0], body, key)).status}`;
  } catch (error) {
    first = `no response: ${error.cause?.code ?? error.message}`;
  }
  const afterFirst = stored(room, key);
  const second = await post(INSTANCES[1], body, key);
  await healthy(INSTANCES[0]);
  return {
    first_attempt: first,
    state_after_first_attempt: afterFirst,
    repeat_through_app_b: { status: second.status, booking_id: second.body.id },
    state_after_repeat: stored(room, key),
    log: faultLines(since),
  };
}

async function clientRetries() {
  step('retries of the client through nginx');
  await healthy(INSTANCES[0]);
  await healthy(INSTANCES[1]);
  const since = new Date().toISOString();
  const room = createRoomType(2);
  const key = randomUUID();
  compose('exec', '-T', 'app-a', 'touch', FAULT);
  const attempts = [];
  const pauses = [];
  const send = async (url, init) => {
    const started = Date.now();
    const response = await fetch(url, init);
    attempts.push({ status: response.status, ms: Date.now() - started });
    return response;
  };
  const api = createApi(NGINX, token, send, {
    ...DEFAULT_POLICY,
    sleep: (ms) => {
      pauses.push(Math.round(ms));
      return sleep(ms);
    },
  });
  const booking = await api.book({ room_type_id: room, check_in: '2027-06-01', nights: 2 }, key);
  await healthy(INSTANCES[0]);
  await healthy(INSTANCES[1]);
  return {
    attempts,
    pauses_ms: pauses,
    booking_id: booking.id,
    state: stored(room, key),
    log: faultLines(since),
  };
}

try {
  token = (await createApi(NGINX, undefined).login(LOGIN.login, LOGIN.password)).access_token;
  const summary = {
    last_room: await lastRoom({ rounds: 20, requests: 30 }),
    lost_response: await lostResponse(),
    client_retries: await clientRetries(),
  };
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  compose('exec', '-T', 'app-b', 'rm', '-f', FAULT);
  sql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));
}
