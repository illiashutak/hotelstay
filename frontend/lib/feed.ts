/**
 * The notifications of the user: live over a WebSocket, with everything missed read from the
 * feed. It subscribes first, keeps what arrives, reads the head and the history up to it, and
 * only then applies what it kept; positions already applied are skipped, a hole is read from the
 * feed. After a break it connects again and reads on from the last applied position.
 */
import { ApiError, type Notification } from './api.ts';

export interface FeedSource {
  ticket: () => Promise<string>;
  head: () => Promise<number>;
  /** One page of notifications after a position, in order. */
  history: (after: number) => Promise<Notification[]>;
}

export interface Socket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  close: () => void;
}

export type FeedStatus = 'connecting' | 'live' | 'reconnecting';

export interface FeedOptions {
  source: FeedSource;
  connect: (ticket: string) => Socket;
  /** `live` is false for history read while catching up. */
  onNotification: (notification: Notification, live: boolean) => void;
  onStatus: (status: FeedStatus) => void;
  /** The server closed the channel because the session is over. */
  onSessionEnded: () => void;
  sleep?: (ms: number) => Promise<void>;
}

const SESSION_ENDED = 1008;
const FIRST_PAUSE_MS = 500;
const MAX_PAUSE_MS = 8000;

export function followNotifications(options: FeedOptions): { stop: () => void } {
  const {
    source,
    connect,
    onNotification,
    onStatus,
    onSessionEnded,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  let applied = 0;
  let stopped = false;
  let socket: Socket | undefined;
  let pause = FIRST_PAUSE_MS;

  const apply = (notification: Notification, live: boolean) => {
    if (!stopped && notification.position > applied) {
      applied = notification.position;
      onNotification(notification, live);
    }
  };

  /** Reads the feed up to `target`; what is newer comes over the channel. */
  const catchUp = async (target: number) => {
    while (!stopped && applied < target) {
      const page = (await source.history(applied)).filter((each) => each.position <= target);
      if (page.length === 0) {
        // nothing is left up to it, so nothing is missing either
        applied = target;
        return;
      }
      page.forEach((notification) => apply(notification, false));
    }
  };

  const receive = async (notification: Notification) => {
    if (notification.position > applied + 1) {
      await catchUp(notification.position - 1);
    }
    apply(notification, true);
  };

  /** One connection: resolves with the close code. */
  const listen = (ticket: string) =>
    new Promise<number>((resolve) => {
      const current = connect(ticket);
      socket = current;
      let kept: Notification[] | undefined = [];
      // one step at a time, so that positions are applied in order
      let work = Promise.resolve();
      const then = (step: () => Promise<void>) => {
        work = work.then(step).catch(() => current.close());
      };
      current.onmessage = (event) => {
        const notification = JSON.parse(String(event.data)) as Notification;
        if (kept) {
          kept.push(notification);
        } else {
          then(() => receive(notification));
        }
      };
      current.onopen = () =>
        then(async () => {
          await catchUp(await source.head());
          const waiting = kept ?? [];
          kept = undefined;
          for (const notification of waiting.sort((a, b) => a.position - b.position)) {
            await receive(notification);
          }
          pause = FIRST_PAUSE_MS;
          onStatus('live');
        });
      current.onclose = (event) => resolve(event.code);
    });

  const run = async () => {
    onStatus('connecting');
    while (!stopped) {
      try {
        const ticket = await source.ticket();
        if (stopped) {
          return;
        }
        const code = await listen(ticket);
        if (stopped) {
          return;
        }
        if (code === SESSION_ENDED) {
          onSessionEnded();
          return;
        }
      } catch (error) {
        if (error instanceof ApiError && error.problem.status === 401) {
          onSessionEnded();
          return;
        }
      }
      onStatus('reconnecting');
      await sleep(pause);
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
    }
  };

  void run();
  return {
    stop: () => {
      stopped = true;
      socket?.close();
    },
  };
}
