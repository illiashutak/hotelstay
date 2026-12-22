// Experiments of Web lab 5 on the running stand; see README.md next to this file.
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createApi } from '../../frontend/lib/api.ts';
import { followNotifications } from '../../frontend/lib/feed.ts';

const NGINX = 'http://localhost:8080';
const GATEWAY_A = 'http://localhost:8091';
const GATEWAY_B = 'http://localhost:8092';
const ORIGIN = 'http://localhost:8081';
const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/web-lab5/', ROOT);
const clients = [];

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const compose = (args) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
/** Does not block the clients: they must answer while a service is stopping. */
const composeAsync = (args, env = {}) =>
  promisify(execFile)('docker', ['compose', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
  });
const sql = (query) =>
  compose([
    ...['exec', '-T', 'postgres', 'psql', '-U', 'app', '-d', 'app', '-q', '-t', '-A'],
    ...['-v', 'ON_ERROR_STOP=1', '-c', query],
  ]).trim();

async function until(condition, what, seconds = 60) {
  for (let attempt = 0; attempt < seconds * 20; attempt += 1) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function logIn(login) {
  const session = await createApi(NGINX, undefined).login(login, `${login}-pass`); // demo data
  return { token: session.access_token, api: createApi(NGINX, session.access_token) };
}

/** A client of the feed, exactly as the page runs it, and a record of what reached it. */
function client(name, session, base) {
  const state = { name, applied: [], frames: [], statuses: [], codes: [], ended: false };
  const source = {
    ticket: () => session.api.wsTicket(),
    head: () => session.api.notificationsHead(),
    history: (after) => session.api.notifications(after),
  };
  state.source = source;
  state.feed = followNotifications({
    source: {
      ticket: () => source.ticket(),
      head: () => source.head(),
      history: (after) => source.history(after),
    },
    connect: (ticket) => {
      const url = `${base.replace('http', 'ws')}/v1/ws?ticket=${ticket}`;
      const socket = new WebSocket(url, { headers: { origin: ORIGIN } });
      socket.addEventListener('message', (event) =>
        state.frames.push({ ...JSON.parse(event.data), at: Date.now() }),
      );
      socket.addEventListener('close', (event) => state.codes.push(event.code));
      return socket;
    },
    onNotification: (notification, live) =>
      state.applied.push({ ...notification, live, at: Date.now() }),
    onStatus: (status) => state.statuses.push({ status, at: Date.now() }),
    onSessionEnded: () => (state.ended = true),
  });
  clients.push(state);
  return state;
}

const live = (state) => state.statuses.at(-1)?.status === 'live';
const times = (list, position) => list.filter((each) => each.position === position).length;
const has = (state, position) => times(state.applied, position) > 0;

function createRoomType() {
  const id = `rt-lab-${randomUUID().slice(0, 8)}`;
  sql(`INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ('${id}', 'h-kyiv', '${id}', 100);
       INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
       SELECT '${id}', night::date, 100, 100, 100000
         FROM generate_series('2027-06-01'::timestamp, '2027-06-30', '1 day') AS night`);
  return id;
}

/**
 * A booking of 20 nights; closing one more of them is one notification of its guest, written in
 * the transaction of the request.
 */
async function closer(guest, staff) {
  const room = createRoomType();
  await guest.api.book({ room_type_id: room, check_in: '2027-06-01', nights: 20 }, randomUUID());
  let night = 0;
  return async () => {
    night += 1;
    const date = (day) => `2027-06-${String(day).padStart(2, '0')}`;
    await staff.api.closeRoomType(room, date(night), date(night + 1));
    return guest.api.notificationsHead();
  };
}

async function delivery(guest, watchers, stranger, count) {
  step(`${count} prepayments watched by both clients`);
  const room = createRoomType();
  const bookings = [];
  for (let i = 0; i < count; i += 1) {
    const booking = await guest.api.book(
      { room_type_id: room, check_in: '2027-06-01', nights: 2 },
      randomUUID(),
    );
    await guest.api.prepay(booking.id, randomUUID());
    bookings.push(booking.id);
  }
  // the outcome of each prepayment; "room ready" of the allocator may follow and is not counted
  const mine = (state) =>
    state.applied.filter((n) => n.kind !== 'room.ready' && bookings.includes(n.payload.booking_id));
  await until(() => watchers.every((w) => mine(w).length === count), 'all notifications', 120);
  await sleep(500);
  const rows = watchers.flatMap((watcher) =>
    mine(watcher).map((n) => ({
      client: watcher.name,
      position: n.position,
      kind: n.kind,
      live: n.live,
      delay_ms: n.at - Date.parse(n.created_at),
    })),
  );
  save(
    'delivery.csv',
    `client,position,kind,live,delay_ms\n${rows.map((row) => Object.values(row)).join('\n')}\n`,
  );
  const delays = rows.map((row) => row.delay_ms).sort((a, b) => a - b);
  return {
    notifications: count,
    applied_once_by_both: watchers.every((watcher) =>
      mine(watcher).every((n) => times(watcher.applied, n.position) === 1),
    ),
    delay_ms: { median: delays[Math.floor(delays.length / 2)], max: delays.at(-1) },
    stranger_received: stranger.frames.length,
  };
}

async function duplicate(watchers, close) {
  step('the same event published twice');
  const position = await close();
  await until(() => watchers.every((w) => has(w, position)), 'the first delivery');
  sql(`UPDATE outbox SET published_at = NULL
        WHERE type = 'notification' AND entity_id = 'u-guest1' AND entity_version = ${position}`);
  await until(() => watchers.every((w) => times(w.frames, position) >= 2), 'the second delivery');
  await sleep(300);
  return watchers.map((watcher) => ({
    client: watcher.name,
    frames: times(watcher.frames, position),
    applied: times(watcher.applied, position),
  }));
}

/** A notification appears after the subscription, before the head or before the history. */
async function race(guest, close, moment) {
  step(`a notification created ${moment}`);
  const state = client(`race ${moment}`, guest, GATEWAY_A);
  const original = state.source[moment === 'before the head' ? 'head' : 'history'];
  let position;
  const inject = async () => {
    if (position !== undefined) return;
    position = 0;
    position = await close();
    await until(() => times(state.frames, position) > 0, 'the frame');
  };
  if (moment === 'before the head') {
    state.source.head = async () => {
      await inject();
      return original();
    };
  } else {
    state.source.history = async (after) => {
      await inject();
      return original(after);
    };
  }
  await until(() => live(state) && position > 0 && has(state, position), 'the client');
  await sleep(300);
  const positions = state.applied.map((n) => n.position);
  state.feed.stop();
  return {
    position,
    frames: times(state.frames, position),
    applied: times(state.applied, position),
    positions_only_grow: positions.every((value, i) => i === 0 || value > positions[i - 1]),
  };
}

async function gatewayStop(guest, onA, onB) {
  step('gateway-a stops while a confirmation is on its way');
  // no refusals here, so that the message on its way is a confirmation
  await composeAsync(['up', '-d', '--wait', 'external-sim'], { SIM_REJECT_SHARE: '0' });
  const room = createRoomType();
  const booking = await guest.api.book(
    { room_type_id: room, check_in: '2027-06-01', nights: 2 },
    randomUUID(),
  );
  const framesBefore = onA.frames.length;
  const { operation } = await guest.api.prepay(booking.id, randomUUID());
  await composeAsync(['stop', 'gateway-a']);
  const exit = compose(['ps', '-a', '--format', '{{.ExitCode}}', 'gateway-a']).trim();
  const confirmed = (state) => state.applied.filter((n) => n.payload.operation_id === operation.id);
  await until(() => confirmed(onB).length === 1, 'the client of gateway-b', 90);
  const whileDown = confirmed(onA).length;
  const startedAt = Date.now();
  await composeAsync(['start', 'gateway-a']);
  await until(() => confirmed(onA).length === 1, 'the client of gateway-a', 90);
  await until(() => live(onA), 'the channel again');
  await sleep(1500);
  const [received] = confirmed(onA);
  return {
    kind: received.kind,
    close_code: onA.codes.find((code) => code !== 1006),
    gateway_exit_code: Number(exit),
    applied_on_b_live: confirmed(onB)[0].live,
    applied_on_a_while_down: whileDown,
    applied_on_a_after_return: confirmed(onA).length,
    a_read_it_from_history: !received.live,
    frames_on_a_after_return: onA.frames.length - framesBefore,
    s_from_gateway_start: Math.round((received.at - startedAt) / 100) / 10,
  };
}

async function publisherStop(watchers, close, guest) {
  step('publisher stopped');
  compose(['stop', 'publisher']);
  const position = await close();
  await sleep(3000);
  const inFeed = (await guest.api.notifications(position - 1)).length;
  const meanwhile = watchers.map((w) => times(w.frames, position));
  compose(['start', 'publisher']);
  await until(() => watchers.every((w) => has(w, position)), 'the delivery after the start');
  await sleep(300);
  return {
    in_feed_while_down: inFeed,
    frames_while_down: meanwhile,
    applied_after_start: watchers.map((w) => times(w.applied, position)),
    delivered_live: watchers.every((w) => w.applied.find((n) => n.position === position).live),
  };
}

/** The HTTP status of a handshake that is refused, or 101. */
async function handshake(session, ticket, origin) {
  const response = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`${GATEWAY_B.replace('http', 'ws')}/v1/ws?ticket=${ticket}`, {
      headers: { origin },
    });
    socket.addEventListener('open', () => {
      socket.close();
      resolve(101);
    });
    socket.addEventListener('error', () => resolve('refused'));
    setTimeout(() => reject(new Error('no answer')), 5000);
  });
  return response;
}

async function access(guest) {
  step('tickets, origin and logout');
  const ticket = await guest.api.wsTicket();
  const first = await handshake(guest, ticket, ORIGIN);
  const again = await handshake(guest, ticket, ORIGIN);
  const foreign = await handshake(guest, await guest.api.wsTicket(), 'http://localhost:8082');

  const leaving = await logIn('guest1');
  const sockets = [
    client('leaving a', leaving, GATEWAY_A),
    client('leaving b', leaving, GATEWAY_B),
  ];
  const staying = client('staying', guest, GATEWAY_A);
  await until(() => [...sockets, staying].every(live), 'the channels');
  const at = Date.now();
  await leaving.api.logout();
  await until(() => sockets.every((s) => s.codes.length > 0), 'the closing');
  const closedAfter = Date.now() - at;
  await sleep(1500);
  return {
    ticket_first_use: first,
    ticket_second_use: again,
    foreign_origin: foreign,
    codes_after_logout: sockets.map((s) => s.codes.at(-1)),
    closed_after_ms: closedAfter,
    did_not_reconnect: sockets.every((s) => s.ended && s.codes.length === 1),
    other_session_still_open: staying.codes.length === 0,
  };
}

try {
  compose(['up', '-d', '--wait']);
  const guest = await logIn('guest1');
  const staff = await logIn('admin');
  const onA = client('gateway-a', guest, GATEWAY_A);
  const onB = client('gateway-b', guest, GATEWAY_B);
  const stranger = client('guest2', await logIn('guest2'), NGINX);
  const watchers = [onA, onB];
  await until(() => [...watchers, stranger].every(live), 'the channels');
  const close = await closer(guest, staff);

  const summary = {
    delivery: await delivery(guest, watchers, stranger, 10),
    duplicate: await duplicate(watchers, close),
    race: [
      await race(guest, close, 'before the head'),
      await race(guest, close, 'before the history'),
    ],
    gateway_stop: await gatewayStop(guest, onA, onB),
    publisher_stop: await publisherStop(watchers, close, guest),
    access: await access(guest),
  };
  summary.stranger_frames_in_all = stranger.frames.length;
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  clients.forEach((each) => each.feed.stop());
  compose(['up', '-d', '--wait']);
  sql(readFileSync(new URL('experiments/cleanup.sql', ROOT), 'utf8'));
}
