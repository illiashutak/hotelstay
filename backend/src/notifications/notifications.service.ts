import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Database } from '../platform/database';
import { type Notification, TICKET_TTL_SECONDS } from './notification';

export interface Ticket {
  ticket: string;
  expires_at: string;
}

export const secretHash = (value: string) => createHash('sha256').update(value).digest('hex');

/** The feed of a user and the tickets of the WebSocket channel (role api). */
@Injectable()
export class NotificationsService {
  constructor(private readonly database: Database) {}

  async list(userId: string, after: number, limit: number): Promise<Notification[]> {
    const rows = await this.database.query<{
      position: bigint;
      type: string;
      data: Record<string, unknown>;
      created_at: Date;
    }>(
      `SELECT position, type, data, created_at FROM notification
        WHERE user_id = $1 AND position > $2
        ORDER BY position
        LIMIT $3`,
      [userId, after, limit],
    );
    return rows.map((row) => ({
      position: Number(row.position),
      kind: row.type,
      payload: row.data,
      created_at: row.created_at.toISOString(),
    }));
  }

  /** The largest position written so far: everything up to it is already readable. */
  async head(userId: string): Promise<number> {
    const [row] = await this.database.query<{ last_position: bigint }>(
      'SELECT last_position FROM notification_counter WHERE user_id = $1',
      [userId],
    );
    return Number(row?.last_position ?? 0);
  }

  /** Bound to the session of `token`, so that logout ends what the ticket opened. */
  async createTicket(userId: string, token: string): Promise<Ticket> {
    const ticket = randomBytes(32).toString('base64url');
    await this.database.query('DELETE FROM ws_ticket WHERE user_id = $1 AND expires_at <= now()', [
      userId,
    ]);
    const [row] = await this.database.query<{ expires_at: Date }>(
      `INSERT INTO ws_ticket (ticket_hash, session_hash, user_id, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       RETURNING expires_at`,
      [secretHash(ticket), secretHash(token), userId, TICKET_TTL_SECONDS],
    );
    return { ticket, expires_at: row!.expires_at.toISOString() };
  }
}
