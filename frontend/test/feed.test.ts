import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, type Notification } from '../lib/api.ts';
import { type FeedStatus, followNotifications, type Socket } from '../lib/feed.ts';

const note = (position: number): Notification => ({
  position,
  kind: 'test',
  payload: {},
  created_at: '2027-01-01T00:00:00.000Z',
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** A server: its feed, the sockets it accepted and what the client applied. */
function setup() {
  const stored: Notification[] = [];
  const sockets: Socket[] = [];
  const applied: [number, boolean][] = [];
  const statuses: FeedStatus[] = [];
  let ended = 0;
  let beforeHead = () => {};
  const push = (socket: Socket, position: number) =>
    socket.onmessage?.({ data: JSON.stringify(note(position)) });
  const start = () =>
    followNotifications({
      source: {
        ticket: () => Promise.resolve('ticket'),
        head: () => {
          beforeHead();
          return Promise.resolve(stored.length);
        },
        // pages of two, to check that all of them are read
        history: (after) =>
          Promise.resolve(
            stored.filter((each) => each.kind !== 'gone' && each.position > after).slice(0, 2),
          ),
      },
      connect: () => {
        const socket: Socket = { onopen: null, onmessage: null, onclose: null, close: () => {} };
        sockets.push(socket);
        return socket;
      },
      onNotification: (each, live) => applied.push([each.position, live]),
      onStatus: (status) => statuses.push(status),
      onSessionEnded: () => (ended += 1),
      sleep: () => Promise.resolve(),
    });
  const store = (count: number) => {
    for (let i = 0; i < count; i += 1) stored.push(note(stored.length + 1));
  };
  // the positions stay counted, but their notifications are gone from the feed
  const forget = () => {
    for (const each of stored) each.kind = 'gone';
  };
  return {
    forget,
    sockets,
    applied,
    statuses,
    store,
    push,
    start,
    ended: () => ended,
    whenHeadIsRead: (action: () => void) => (beforeHead = action),
  };
}

const positions = (applied: [number, boolean][]) => applied.map(([position]) => position);

describe('notification feed', () => {
  it('applies once what appears between subscribing and reading the head', async () => {
    const server = setup();
    server.store(3);
    server.whenHeadIsRead(() => {
      server.store(1);
      server.push(server.sockets[0], 4);
      server.whenHeadIsRead(() => {});
    });
    const feed = server.start();
    await settle();
    server.sockets[0].onopen?.();
    await settle();
    assert.deepEqual(positions(server.applied), [1, 2, 3, 4]);
    assert.equal(server.statuses.at(-1), 'live');
    feed.stop();
  });

  it('reads a hole from the feed and ignores a repeated delivery', async () => {
    const server = setup();
    const feed = server.start();
    await settle();
    server.sockets[0].onopen?.();
    await settle();
    server.store(3);
    server.push(server.sockets[0], 3);
    server.push(server.sockets[0], 3);
    server.push(server.sockets[0], 2);
    await settle();
    assert.deepEqual(server.applied, [
      [1, false],
      [2, false],
      [3, true],
    ]);
    feed.stop();
  });

  it('stays live when positions before the head are no longer in the feed', async () => {
    const server = setup();
    server.store(3);
    server.whenHeadIsRead(() => server.forget());
    const feed = server.start();
    await settle();
    server.sockets[0].onopen?.();
    await settle();
    server.push(server.sockets[0], 4);
    await settle();
    assert.deepEqual(server.applied, [[4, true]]);
    feed.stop();
  });

  it('connects again after a break and reads what it missed', async () => {
    const server = setup();
    server.store(1);
    const feed = server.start();
    await settle();
    server.sockets[0].onopen?.();
    await settle();
    server.store(3);
    server.sockets[0].onclose?.({ code: 1012 });
    await settle();
    assert.equal(server.sockets.length, 2);
    server.sockets[1].onopen?.();
    await settle();
    assert.deepEqual(positions(server.applied), [1, 2, 3, 4]);
    assert.deepEqual(server.statuses, ['connecting', 'live', 'reconnecting', 'live']);
    feed.stop();
  });

  it('does not connect again when the session is over', async () => {
    const server = setup();
    server.start();
    await settle();
    server.sockets[0].onclose?.({ code: 1008 });
    await settle();
    assert.equal(server.ended(), 1);
    assert.equal(server.sockets.length, 1);
  });

  it('treats a refused ticket as the end of the session', async () => {
    let ended = false;
    const unauthorized = new ApiError({
      status: 401,
      title: 'no',
      detail: undefined,
      requestId: null,
    });
    followNotifications({
      source: {
        ticket: () => Promise.reject(unauthorized),
        head: () => Promise.resolve(0),
        history: () => Promise.resolve([]),
      },
      connect: () => assert.fail('no ticket, no connection'),
      onNotification: () => {},
      onStatus: () => {},
      onSessionEnded: () => (ended = true),
    });
    await settle();
    assert.equal(ended, true);
  });
});
