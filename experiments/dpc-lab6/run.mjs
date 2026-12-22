// Experiments of DPC lab 6 on the running stand; see README.md next to this file.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab6/', ROOT);
const COMPUTE = 'http://localhost:8000';
const HEADERS = { Authorization: 'Bearer dev-token', 'Content-Type': 'application/json' };

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const options = (env) => ({ cwd: ROOT, env: { ...process.env, ...env } });
const compose = (args, env = {}, input) =>
  execFileSync('docker', ['compose', ...args], {
    ...options(env),
    ...(input ? { input } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
const sql = (text) =>
  compose(
    ['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-v', 'ON_ERROR_STOP=1', '-qAt'],
    {},
    text,
  );
const cleanup = () => sql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));

async function until(condition, what, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await condition().catch(() => false);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const get = async (path) => {
  const response = await fetch(`${COMPUTE}${path}`, { headers: HEADERS });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
};
const history = () => get('/v1/history');
/** The owner the resource accepts, once it is also the owner of the role. */
async function registered() {
  const [role, { registered: resource }] = [await get('/v1/coordinator'), await history()];
  return role.generation === resource.generation ? resource : false;
}
const other = (name) => (name === 'coordinator-a' ? 'coordinator-b' : 'coordinator-a');

// a container keeps the failed checks of its pause for a while after it is resumed
const healthy = (service) =>
  until(
    async () => compose(['ps', '--format', '{{.Health}}', service]).trim() === 'healthy',
    `${service} to be healthy`,
  );

/** From the start of the command on the owner to the registration of the new one. */
async function transition(command) {
  const before = await until(registered, 'an owner');
  const started = Date.now();
  const child = spawn('docker', ['compose', command, before.owner], {
    ...options({}),
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  const after = await until(async () => {
    const now = await registered();
    return now && now.generation > before.generation ? now : false;
  }, 'a new owner');
  const ms = Date.now() - started;
  await exited;
  compose(['up', '-d', '--wait', '--no-deps', before.owner]);
  await sleep(2000);
  return { command, from: before, to: after, ms };
}

async function channelBooking(roomType, checkIn) {
  const requestId = `lab6-${randomUUID().slice(0, 13)}`;
  const response = await fetch(`${COMPUTE}/v1/channel-bookings`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      request_id: requestId,
      room_type_id: roomType,
      check_in: checkIn,
      nights: 2,
    }),
  });
  if (response.status !== 202) throw new Error(`channel booking: ${response.status}`);
  return until(async () => {
    const request = await get(`/v1/channel-bookings/${requestId}`);
    return request.state === 'done' ? request.booking_id : false;
  }, 'the channel booking');
}

async function stalePause(fencing) {
  step(`paused owner, FENCING=${fencing}`);
  cleanup();
  compose(['up', '-d', '--wait', '--no-deps', 'compute'], { FENCING: fencing });
  const roomType = `rt-lab-${randomUUID().slice(0, 8)}`;
  sql(`INSERT INTO room_type (id, hotel_id, name, rooms)
       VALUES ('${roomType}', 'h-kyiv', '${roomType}', 2);
       INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT '${roomType}', night::date, 2, 2, 100000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-30', '1 day') AS night;`);

  const a = await until(registered, 'an owner');
  const flag = `/faults/allocator_hold_${a.owner}`;
  const holding = () =>
    compose(['logs', '--no-log-prefix', '--since', '30s', a.owner]).includes('fault.hold');
  compose(['exec', '-T', a.owner, 'touch', flag]);
  try {
    const b1 = await channelBooking(roomType, '2027-06-02');
    await until(async () => holding(), 'the owner before its write');
    compose(['pause', a.owner]);
    const paused = Date.now();
    const b0 = await channelBooking(roomType, '2027-06-01');
    const names = { [b0]: 'b0', [b1]: 'b1' };
    const assigns = async () =>
      (await history()).operations.filter((o) => o.kind === 'assign' && o.booking_id in names);
    const b = await until(async () => {
      const now = await registered();
      return now && now.owner === other(a.owner) ? now : false;
    }, 'the other owner');
    await until(async () => (await assigns()).length === 2, 'the writes of the new owner');
    compose(['exec', '-T', b.owner, 'rm', flag]);
    compose(['unpause', a.owner]);
    const resumedAfterMs = Date.now() - paused;
    const operations = await until(async () => {
      const list = await assigns();
      return list.some((o) => o.owner === a.owner) ? list : false;
    }, 'the write of the old owner');
    const check = await get('/v1/history/check');
    const rooms = sql(
      `SELECT booking_id || ' ' || room_no FROM room_assignment WHERE room_type_id = '${roomType}'`,
    );
    const log = compose(['logs', '--no-log-prefix', '--since', '30s', a.owner])
      .split('\n')
      .filter((line) => /role\.|fault\.|write\./.test(line))
      .map((line) => JSON.parse(line))
      .map(({ time, message, generation, status, reason }) => ({
        time,
        message,
        generation,
        status,
        reason,
      }));
    const name = (bookingId) => names[bookingId] ?? bookingId;
    return {
      fencing,
      a: { owner: a.owner, generation: a.generation },
      b: { owner: b.owner, generation: b.generation },
      paused_ms: resumedAfterMs,
      operations: operations.map((o) => ({ ...o, booking_id: name(o.booking_id) })),
      rooms: Object.fromEntries(
        rooms
          .trim()
          .split('\n')
          .map((line) => line.split(' '))
          .map(([bookingId, room]) => [name(bookingId), Number(room)])
          .sort(),
      ),
      check: {
        ok: check.ok,
        double_booked: check.double_booked.map((each) => ({
          room_no: each.room_no,
          bookings: each.booking_ids.map(name).sort(),
        })),
        stale_accepted: check.stale_accepted.map((o) => ({
          owner: o.owner,
          generation: o.generation,
          booking: name(o.booking_id),
          room_no: o.room_no,
        })),
      },
      log_of_a: log,
    };
  } finally {
    // the other coordinator shares the volume of the flags
    compose(['exec', '-T', other(a.owner), 'rm', '-f', flag]);
    if (compose(['ps', '--status', 'paused', '-q', a.owner]).trim()) {
      compose(['unpause', a.owner]);
    }
    await healthy(a.owner);
  }
}

const summary = { transitions: [], paused: [] };
try {
  step('transition of the role');
  for (const command of ['kill', 'stop']) {
    for (let run = 1; run <= 3; run += 1) {
      summary.transitions.push({ run, ...(await transition(command)) });
    }
  }
  for (const fencing of ['on', 'off']) {
    summary.paused.push(await stalePause(fencing));
  }
} finally {
  cleanup();
  compose(['up', '-d', '--wait']);
}
summary.check_after_cleanup = await get('/v1/history/check');

save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
save(
  'transitions.csv',
  [
    'command,run,ms,from_generation,to_generation',
    ...summary.transitions.map((t) =>
      [t.command, t.run, t.ms, t.from.generation, t.to.generation].join(','),
    ),
  ].join('\n') + '\n',
);
console.log(
  JSON.stringify(
    {
      transitions: summary.transitions.map((t) => `${t.command} ${t.ms}`),
      paused: summary.paused.map(({ fencing, rooms, check }) => ({ fencing, rooms, check })),
    },
    null,
    1,
  ),
);
