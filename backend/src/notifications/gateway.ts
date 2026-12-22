/**
 * A WebSocket gateway (role gateway, two instances). It reads every notification with a consumer
 * group of its own and sends each to the connections of its user that it holds. A connection is
 * accepted with a one-time ticket and belongs to the session that asked for it: when that
 * session is gone (logout or expiry) the connection is closed with 1008.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Consumer } from 'kafkajs';
import { type WebSocket, WebSocketServer } from 'ws';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';
import type { DomainEvent } from '../platform/outbox';
import { Readiness } from '../platform/readiness';
import type { Notification } from './notification';
import { secretHash } from './notifications.service';

interface Connection {
  userId: string;
  sessionHash: string;
}

/** How often the sessions of the open connections are checked. */
const SESSION_CHECK_MS = 1000;
/** How long a stop waits for a client to answer the closing frame. */
const CLOSE_WAIT_MS = 500;
/** A stop closes the connections one after another, at most this far apart. */
const CLOSE_STEP_MS = 100;

@Injectable()
export class NotificationGateway implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  private readonly connections = new Map<WebSocket, Connection>();
  private consumer: Consumer | undefined;
  private sessionCheck: NodeJS.Timeout | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly database: Database,
    private readonly logger: JsonLogger,
    private readonly adapter: HttpAdapterHost,
    private readonly readiness: Readiness,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.consumer = createKafka(this.config, this.logger).consumer({
      // every instance has its own group and so receives every message
      groupId: `${this.config.instance}-notifications`,
      // leaving the group waits for the current fetch, and a stop must be over in seconds
      maxWaitTimeInMs: 500,
      // a gateway that was killed is back in its group after at most this time
      sessionTimeout: 8000,
      heartbeatInterval: 1000,
    });
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: this.config.notificationsTopic });
    await this.consumer.run({
      eachMessage: ({ message }) => {
        this.deliver(message.value);
        return Promise.resolve();
      },
    });
    const http = this.adapter.httpAdapter.getHttpServer() as Server;
    http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      this.accept(request, socket, head).catch((error: unknown) => {
        this.logger.error(`connection not accepted: ${String(error)}`);
        refuse(socket, 503, 'Service Unavailable');
      });
    });
    this.sessionCheck = setInterval(() => void this.closeEndedSessions(), SESSION_CHECK_MS);
  }

  /**
   * Refuses new connections, then closes the open ones with 1012 spread over the drain, so their
   * clients do not all come back to the other gateway at the same moment.
   */
  async beforeApplicationShutdown(): Promise<void> {
    const drained = this.readiness.drain();
    clearInterval(this.sessionCheck);
    const sockets = [...this.connections.keys()];
    const step = Math.min(CLOSE_STEP_MS, this.config.shutdownDrainMs / (sockets.length || 1));
    const closing: Promise<void>[] = [];
    for (const socket of sockets) {
      closing.push(closeForRestart(socket));
      await sleep(step);
    }
    await Promise.all([...closing, drained]);
    // only now: the connections that waited for their turn still got their notifications
    await this.consumer?.disconnect();
  }

  private async accept(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://gateway');
    if (this.readiness.draining) {
      refuse(socket, 503, 'Service Unavailable');
      return;
    }
    if (url.pathname !== '/v1/ws') {
      refuse(socket, 404, 'Not Found');
      return;
    }
    const ticket = url.searchParams.get('ticket');
    // the origin first, so that a foreign page cannot use up a ticket
    const owner =
      request.headers.origin === this.config.clientOrigin && ticket
        ? await this.redeem(ticket)
        : undefined;
    if (!owner) {
      // the URL is not logged: it carries the ticket
      this.logger.warn('ws.refused');
      refuse(socket, 403, 'Forbidden');
      return;
    }
    this.server.handleUpgrade(request, socket, head, (connection) => {
      this.connections.set(connection, owner);
      connection.on('close', () => this.connections.delete(connection));
      connection.on('error', () => connection.terminate());
      this.logger.info('ws.connected', { user_id: owner.userId, open: this.connections.size });
    });
  }

  /** A ticket works once: taking it is one statement. */
  private async redeem(ticket: string): Promise<Connection | undefined> {
    const [row] = await this.database.query<{ user_id: string; session_hash: string }>(
      `DELETE FROM ws_ticket t USING session s
        WHERE t.ticket_hash = $1 AND t.expires_at > now()
          AND s.token_hash = t.session_hash AND s.expires_at > now()
       RETURNING t.user_id, t.session_hash`,
      [secretHash(ticket)],
    );
    return row ? { userId: row.user_id, sessionHash: row.session_hash } : undefined;
  }

  private deliver(value: Buffer | null): void {
    let event: DomainEvent;
    try {
      event = JSON.parse(String(value)) as DomainEvent;
    } catch {
      this.logger.error('a message of the notifications topic is not JSON, skipped');
      return;
    }
    const { kind, payload } = (event.data ?? {}) as Pick<Notification, 'kind' | 'payload'>;
    const notification: Notification = {
      position: event.entity_version,
      kind,
      payload,
      created_at: event.occurred_at,
    };
    let sent = 0;
    for (const [socket, { userId }] of this.connections) {
      // the recipient comes from the event of the server, never from a client
      if (userId === event.entity_id && socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(notification));
        sent += 1;
      }
    }
    if (sent > 0) {
      this.logger.info('ws.sent', { event_id: event.id, position: notification.position, sent });
    }
  }

  private async closeEndedSessions(): Promise<void> {
    if (this.connections.size === 0) {
      return;
    }
    try {
      const hashes = [...new Set([...this.connections.values()].map((each) => each.sessionHash))];
      const rows = await this.database.query<{ token_hash: string }>(
        'SELECT token_hash FROM session WHERE token_hash = ANY($1) AND expires_at > now()',
        [hashes],
      );
      const alive = new Set(rows.map((row) => row.token_hash));
      for (const [socket, { sessionHash }] of this.connections) {
        if (hashes.includes(sessionHash) && !alive.has(sessionHash)) {
          socket.close(1008, 'session ended');
        }
      }
    } catch (error) {
      this.logger.warn(`sessions not checked: ${String(error)}`);
    }
  }
}

/** Sends 1012 and waits for the answer of the client, but not for ever. */
function closeForRestart(socket: WebSocket): Promise<void> {
  if (socket.readyState === socket.CLOSED) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const cut = setTimeout(() => socket.terminate(), CLOSE_WAIT_MS);
    socket.once('close', () => {
      clearTimeout(cut);
      resolve();
    });
    socket.close(1012, 'service restart');
  });
}

function refuse(socket: Duplex, status: number, title: string): void {
  const body = JSON.stringify({ type: 'about:blank', title, status });
  socket.end(
    `HTTP/1.1 ${status} ${title}\r\nContent-Type: application/problem+json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
}
