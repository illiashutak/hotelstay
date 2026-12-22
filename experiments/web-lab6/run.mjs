// Experiment of Web lab 6 on the running stand: update from the previous version under load, the
// change of the data, the way back and the stop of an instance. See README.md next to this file.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createApi as createNewApi } from '../../frontend/lib/api.ts';

const NGINX = 'http://localhost:8080';
const GATEWAYS = ['http://localhost:8091', 'http://localhost:8092'];
const ORIGIN = 'http://localhost:8081';
const ROOT = new URL('../../', import.meta.url);
const CWD = fileURLToPath(ROOT);
const RESULTS = new URL('results/web-lab6/', ROOT);
const RATE = Number(process.env.RATE ?? 40);
/** The components that are replaced, in the order of the update. */
const APPS = ['app-a', 'app-b'];
const OTHERS = ['gateway-a', 'gateway-b', 'publisher', 'worker'];

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const run = (command, args, env = {}) =>
  execFileSync(command, args, {
    cwd: CWD,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 1 << 28,
  });
const compose = (args, env) => run('docker', ['compose', ...args], env).toString();
/** Does not block the load while containers are replaced. */
const later = async (command, args, env = {}) =>
  (await promisify(execFile)(command, args, { cwd: CWD, env: { ...process.env, ...env } })).stdout;
const sql = (query) =>
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-t', '-A'],
    ...['-v', 'ON_ERROR_STOP=1', '-c', query],
  ]).trim();
const migrate = () => compose(['run', '--rm', '--no-deps', 'migrate']);
const cleanup = () => sql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));
const backfill = () =>
  compose([
    ...['run', '--rm', '--no-deps', 'app-a'],
    ...['node', 'dist/bookings/backfill-services.js'],
  ]).trim();
const flag = (value) => run('tools/feature-flag.sh', [value]).toString().trim();
const data = () => ({
  services_null: Number(sql('SELECT count(*) FROM booking WHERE services_minor IS NULL')),
  services_zero: Number(sql('SELECT count(*) FROM booking WHERE services_minor = 0')),
  services_bought: Number(sql('SELECT count(*) FROM booking WHERE services_minor > 0')),
  package_rows: Number(sql('SELECT count(*) FROM booking_package')),
});

/** The source of the previous version: the parent of the commit that added the expand step. */
function previousVersion() {
  const added = run('git', [
    ...['log', '--diff-filter=A', '--format=%H', '--'],
    'migrations/011_service_packages.sql',
  ])
    .toString()
    .trim();
  if (!added) throw new Error('commit the change first: the previous version is taken from git');
  return `${added}^`;
}

function buildPrevious(commit) {
  const dir = mkdtempSync(join(tmpdir(), 'hotelstay-v1-'));
  const archive = run('git', [
    ...['archive', commit, 'backend', 'frontend/lib', 'frontend/package.json'],
  ]);
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  run('docker', ['build', '-q', '-t', 'hotelstay-backend:v1', join(dir, 'backend')]);
  return dir;
}

/** Version 010 of the schema: exactly what migration 011 added is taken away again. */
function schemaOfPreviousVersion() {
  sql(`BEGIN;
       DROP TABLE booking_package, service_package, feature_flag;
       ALTER TABLE booking DROP COLUMN services_minor;
       DELETE FROM schema_migrations WHERE version = '011';
       COMMIT`);
}

function createRoomType(rooms) {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  sql(`INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', ${rooms});
       INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT '${id}', night::date, ${rooms}, ${rooms}, 100000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-30', '1 day') AS night`);
  return id;
}

/** Every attempt on the wire, also those that the client of the previous version repeats. */
const attempts = { total: 0, no_answer: 0, status_5xx: 0 };
const counted = async (url, init = {}) => {
  attempts.total += 1;
  try {
    const response = await fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(10_000),
    });
    if (response.status >= 500) attempts.status_5xx += 1;
    return response;
  } catch (error) {
    attempts.no_answer += 1;
    throw error;
  }
};

/**
 * A constant arrival of operations of the old client, not waiting for the answers. An operation is
 * a technical error when, after the retries of the client itself, it ends without an answer or with
 * a status other than 2xx or 409; 409 is a refusal by the rules of the domain.
 */
function load(api, rooms) {
  const phases = [];
  const operations = [];
  const bookings = [];
  const prepayments = [];
  const errors = [];
  const pending = new Set();
  const startedAt = Date.now();
  let n = 0;
  let phase;
  const anyBooking = () => bookings[Math.floor(Math.random() * bookings.length)];
  const day = () => `2027-06-${String(1 + Math.floor(Math.random() * 28)).padStart(2, '0')}`;
  const book = async (room, check_in = day()) => {
    const booking = await api.book({ room_type_id: room, check_in, nights: 1 }, randomUUID());
    bookings.push(booking.id);
    return booking;
  };
  const mix = [
    () => api.hotels(),
    () => api.availability(rooms.free, '2027-06-01', '2027-06-08'),
    () => api.me(),
    () => book(rooms.free),
    () => (bookings.length ? api.booking(anyBooking()) : api.me()),
    () => api.notificationsHead(),
    () => api.hotels(),
    // a room type that is sold out: the expected refusal
    () => book(rooms.full, '2027-06-01'),
  ];
  const one = async (work) => {
    const at = Date.now();
    const record = { second: Math.floor((at - startedAt) / 1000), phase, outcome: 'ok' };
    try {
      await work();
    } catch (error) {
      const status = error.problem?.status;
      record.outcome = status === 409 ? 'rejected' : 'technical';
      if (record.outcome === 'technical') errors.push({ second: record.second, phase, status });
    }
    record.ms = Date.now() - at;
    operations.push(record);
  };
  const start = (work) => {
    const running = one(work);
    pending.add(running);
    void running.then(() => pending.delete(running));
  };
  const timer = setInterval(() => {
    start(mix[n % mix.length]);
    n += 1;
    // one long operation in five seconds, so the sequential handler keeps up with the simulator
    if (n % (RATE * 5) === 0) {
      start(async () => {
        const booking = await book(rooms.free);
        const { operation } = await api.prepay(booking.id, randomUUID());
        prepayments.push(operation.id);
      });
    }
  }, 1000 / RATE);
  return {
    mark(name) {
      phase = name;
      phases.push({ phase: name, from_s: Math.round((Date.now() - startedAt) / 1000) });
      step(name);
    },
    async stop() {
      clearInterval(timer);
      await Promise.all(pending);
      return { phases, operations, prepayments, errors };
    },
  };
}

/** A client of the feed of the previous version, on one gateway. */
function watcher(followNotifications, api, base) {
  const state = { applied: [], codes: [], live: 0 };
  state.feed = followNotifications({
    source: {
      ticket: () => api.wsTicket(),
      head: () => api.notificationsHead(),
      history: (after) => api.notifications(after),
    },
    connect: (ticket) => {
      const url = `${base.replace('http', 'ws')}/v1/ws?ticket=${ticket}`;
      const socket = new WebSocket(url, { headers: { origin: ORIGIN } });
      socket.addEventListener('close', (event) =>
        state.codes.push({ code: event.code, at: Date.now() }),
      );
      return socket;
    },
    onNotification: (notification, live) => {
      state.applied.push(notification.position);
      if (live) state.live += 1;
    },
    onStatus: (status) => (state.status = status),
    onSessionEnded: () => undefined,
  });
  return state;
}

/** One notification a second: the staff close one more night of a booking of the guest. */
async function notifier(guest, staff) {
  const bookings = [];
  for (let i = 0; i < 12; i += 1) {
    const room = createRoomType(5);
    await guest.book({ room_type_id: room, check_in: '2027-06-01', nights: 30 }, randomUUID());
    bookings.push(room);
  }
  const date = (night) => new Date(Date.UTC(2027, 5, 1 + night)).toISOString().slice(0, 10);
  let n = 0;
  let failed = 0;
  const timer = setInterval(() => {
    const room = bookings[Math.floor(n / 30)];
    const night = n % 30;
    n += 1;
    if (room) staff.closeRoomType(room, date(night), date(night + 1)).catch(() => (failed += 1));
  }, 1000);
  return {
    stop() {
      clearInterval(timer);
      return { closings: n, closings_failed: failed };
    },
  };
}

async function history(api, after) {
  const all = [];
  for (let from = after; ; from = all.at(-1).position) {
    const page = await api.notifications(from);
    all.push(...page);
    if (page.length < 100) return all;
  }
}

/** SIGTERM for app-a while a request of it waits for a row lock. */
async function stopWithRequest() {
  step('SIGTERM for app-a with a started request');
  const lock = spawn(
    'docker',
    ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q'],
    { cwd: CWD, stdio: ['pipe', 'ignore', 'inherit'] },
  );
  lock.stdin.write("BEGIN;\nSELECT 1 FROM app_user WHERE id = 'u-guest2' FOR UPDATE;\n");
  await sleep(1000);
  // asked from app-b, past nginx, so that it is exactly app-a that answers
  const probe = later('docker', [
    ...['compose', 'exec', '-T', 'app-b', 'node', '-e'],
    `const base = 'http://app-a:8000';
     const t0 = Date.now();
     const login = fetch(base + '/v1/auth/login', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ login: 'guest2', password: 'guest2-pass' }),
     }).then((r) => ({ status: r.status, ms: Date.now() - t0 }), () => ({ status: 0 }));
     (async () => {
       const ready = [];
       for (let i = 0; i < 100; i += 1) {
         const status = await fetch(base + '/ready').then((r) => r.status, () => 0);
         if (ready.at(-1)?.status !== status) ready.push({ status, ms: Date.now() - t0 });
         if (status === 0) break;
         await new Promise((r) => setTimeout(r, 100));
       }
       console.log(JSON.stringify({ ready, login: await login }));
     })();`,
  ]);
  await sleep(1500);
  const stoppedAt = Date.now();
  const stop = later('docker', ['compose', 'stop', 'app-a']);
  await sleep(4000);
  lock.stdin.end('COMMIT;\n');
  const answered = JSON.parse(await probe);
  await stop;
  const result = {
    ...answered,
    stop_ms: Date.now() - stoppedAt,
    exit_code: Number(compose(['ps', '-a', '--format', '{{.ExitCode}}', 'app-a']).trim()),
    log: compose(['logs', '--no-log-prefix', '--since', '30s', 'app-a'])
      .split('\n')
      .filter((line) => line.includes('shutdown.'))
      .map((line) => JSON.parse(line).message ?? line),
  };
  compose(['up', '-d', '--wait', 'app-a']);
  return result;
}

const commit = previousVersion();
// the subject, not the hash: it stays the same when the history is rewritten
const previousSubject = run('git', ['log', '-1', '--format=%s', commit]).toString().trim();
let dir;
try {
  step(`previous version: ${previousSubject}`);
  compose(['up', '-d', '--wait']);
  migrate();
  cleanup();
  dir = buildPrevious(commit);
  const { createApi } = await import(pathToFileURL(join(dir, 'frontend/lib/api.ts')));
  const { followNotifications } = await import(pathToFileURL(join(dir, 'frontend/lib/feed.ts')));

  step('the stand of the previous version');
  schemaOfPreviousVersion();
  compose(
    ['up', '-d', '--no-deps', '--no-build', '--force-recreate', '--wait', ...APPS, ...OTHERS],
    { APP_TAG: 'v1' },
  );
  await sleep(2000);

  const session = async (login) => {
    const { access_token } = await createApi(NGINX, undefined).login(login, `${login}-pass`);
    return { token: access_token, api: createApi(NGINX, access_token, counted) };
  };
  const guest = await session('guest1');
  const staff = await session('admin');
  const plain = createApi(NGINX, guest.token);
  const rooms = { free: createRoomType(1000), full: createRoomType(1) };
  await plain.book({ room_type_id: rooms.full, check_in: '2027-06-01', nights: 1 }, randomUUID());
  const watchers = GATEWAYS.map((base) => watcher(followNotifications, plain, base));
  while (!watchers.every((each) => each.status === 'live')) await sleep(100);
  const headAtStart = await plain.notificationsHead();
  const notifications = await notifier(plain, createApi(NGINX, staff.token));
  const traffic = load(guest.api, rooms);

  traffic.mark('version 1');
  await sleep(10_000);

  traffic.mark('update: app-a, app-b');
  const appsLog = await later('tools/rolling-update.sh', APPS);
  traffic.mark('update: gateways, publisher, worker');
  const othersLog = await later('tools/rolling-update.sh', OTHERS);
  // the steps of the script only, without the lines of the image build
  const steps = `${appsLog}${othersLog}`
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
  save('update.txt', `${steps.join('\n')}\n`);

  traffic.mark('new version, flag off');
  await sleep(5000);
  const afterUpdate = data();
  let refused;
  try {
    flag('on');
    refused = false;
  } catch (error) {
    // only the refusal of the script counts, not any other failure
    const message = error.stderr.toString().trim();
    if (!message.startsWith('not switched')) throw error;
    refused = message;
  }

  traffic.mark('backfill, flag on');
  const filled = backfill().split('\n').at(-1);
  flag('on');
  const current = createNewApi(NGINX, guest.token);
  const bought = await current.book(
    {
      room_type_id: rooms.free,
      check_in: '2027-06-10',
      nights: 2,
      package_ids: ['sp-kyiv-breakfast', 'sp-kyiv-transfer'],
    },
    randomUUID(),
  );
  await sleep(5000);
  const withPackages = data();

  traffic.mark('rollback to version 1');
  flag('off');
  const previous = { APP_TAG: 'v1', BUILD: '0', READY_PATH: '/health' };
  await later('tools/rolling-update.sh', [...APPS, ...OTHERS], previous);
  await sleep(3000);
  const seenByOld = await plain.booking(bought.id);
  const madeByOld = await plain.book(
    { room_type_id: rooms.free, check_in: '2027-06-12', nights: 1 },
    randomUUID(),
  );
  const rolledBack = {
    ...data(),
    old_client_sees_total: seenByOld.total_minor,
    old_client_sees_packages: seenByOld.packages ?? null,
    new_booking_services_minor: sql(
      `SELECT coalesce(services_minor::text, 'NULL') FROM booking WHERE id = '${madeByOld.id}'`,
    ),
  };

  traffic.mark('update again, backfill, flag on');
  await later('tools/rolling-update.sh', [...APPS, ...OTHERS]);
  const filledAgain = backfill().split('\n').at(-1);
  flag('on');
  const restored = await current.booking(bought.id);
  await sleep(5000);

  const { phases, operations, prepayments, errors } = await traffic.stop();
  const closings = notifications.stop();

  step('the notifications and the long operations after all of that');
  const states = {};
  for (let attempt = 0; attempt < 120; attempt += 1) {
    for (const key of Object.keys(states)) delete states[key];
    for (const id of prepayments) {
      const { operation } = await plain.operation(id);
      states[operation.status] = (states[operation.status] ?? 0) + 1;
    }
    if (!states.pending && !states.running) break;
    await sleep(1000);
  }
  await sleep(3000);
  const stored = await history(plain, headAtStart);
  const readAt = Date.now();
  const delivery = watchers.map((each, i) => {
    const got = new Set(each.applied);
    const missing = stored.filter(({ position }) => !got.has(position));
    return {
      gateway: ['a', 'b'][i],
      stored: stored.length,
      applied_live: each.live,
      missing: missing.length,
      missing_list: missing.map((one) => ({
        position: one.position,
        kind: one.kind,
        age_ms: readAt - Date.parse(one.created_at),
        last_stored: stored.at(-1).position,
      })),
      applied_twice: each.applied.length - got.size,
      close_codes: each.codes.reduce(
        (all, { code }) => ({ ...all, [code]: (all[code] ?? 0) + 1 }),
        {},
      ),
    };
  });
  watchers.forEach((each) => each.feed.stop());

  const percentile = (list, share) =>
    list[Math.min(list.length - 1, Math.floor(list.length * share))];
  const summarize = (list) => {
    const ms = list.map((each) => each.ms).sort((a, b) => a - b);
    const technical = list.filter((each) => each.outcome === 'technical').length;
    return {
      operations: list.length,
      technical_errors: technical,
      technical_share_percent: Math.round((technical / (list.length || 1)) * 10_000) / 100,
      domain_rejections: list.filter((each) => each.outcome === 'rejected').length,
      p50_ms: percentile(ms, 0.5),
      p99_ms: percentile(ms, 0.99),
      max_ms: ms.at(-1),
    };
  };
  const seconds = [...new Set(operations.map((each) => each.second))].sort((a, b) => a - b);
  save(
    'load.csv',
    `second,operations,technical_errors,rejected,p99_ms,max_ms\n${seconds
      .map((second) => {
        const s = summarize(operations.filter((each) => each.second === second));
        return [second, s.operations, s.technical_errors, s.domain_rejections, s.p99_ms, s.max_ms];
      })
      .join('\n')}\n`,
  );

  const summary = {
    previous_version: previousSubject,
    rate_per_s: RATE,
    duration_s: seconds.at(-1) + 1,
    error_rule:
      'technical error: no answer or a status other than 2xx and 409 after the retries of the client; 409 is counted as a refusal of the domain',
    total: summarize(operations),
    attempts_on_the_wire: attempts,
    phases: phases.map((each) => ({
      ...each,
      ...summarize(operations.filter((one) => one.phase === each.phase)),
    })),
    errors: errors.slice(0, 20),
    prepayments: { started: prepayments.length, final: states },
    closings,
    delivery,
    data: {
      after_update: afterUpdate,
      flag_refused_before_backfill: refused,
      backfill: filled,
      after_purchase: withPackages,
      rolled_back: rolledBack,
      backfill_after_second_update: filledAgain,
      packages_after_second_update: restored.packages.map((each) => each.id),
    },
    stop: await stopWithRequest(),
  };
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  // printed here: a failure of the restoring below must not hide it
  console.error(String(error.stderr ?? '') || error);
  process.exitCode = 1;
} finally {
  // whatever happened: the schema and the images of the current version, no test data
  migrate();
  compose(['up', '-d', '--wait']);
  flag('off');
  cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
  process.exit();
}
