import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { problem } from '../platform/problem';
import { hashPassword, verifyPassword } from './passwords';

export interface User {
  id: string;
  name: string;
  role: 'user' | 'staff';
}

export interface Session {
  access_token: string;
  token_type: 'Bearer';
  expires_at: string;
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Opaque tokens: the server keeps their hashes, so logout really ends a session. */
@Injectable()
export class Sessions {
  // checked for unknown logins too, so that the time of the answer does not tell who exists
  private readonly nobody = hashPassword(randomBytes(16).toString('hex'));

  constructor(
    private readonly database: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async login(login: string, password: string): Promise<Session> {
    const [user] = await this.database.query<{ id: string; password_hash: string }>(
      'SELECT id, password_hash FROM app_user WHERE login = $1',
      [login],
    );
    const valid = await verifyPassword(password, user?.password_hash ?? (await this.nobody));
    if (!user || !valid) {
      throw problem(401, 'wrong login or password');
    }
    const token = randomBytes(32).toString('base64url');
    await this.database.query('DELETE FROM session WHERE user_id = $1 AND expires_at <= now()', [
      user.id,
    ]);
    const [session] = await this.database.query<{ expires_at: Date }>(
      `INSERT INTO session (token_hash, user_id, expires_at)
       VALUES ($1, $2, now() + make_interval(secs => $3))
       RETURNING expires_at`,
      [tokenHash(token), user.id, this.config.sessionTtlSeconds],
    );
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_at: session!.expires_at.toISOString(),
    };
  }

  /** The owner of a live session. */
  async user(token: string): Promise<User | undefined> {
    const [user] = await this.database.query<User & Record<string, unknown>>(
      `SELECT u.id, u.name, u.role FROM session s JOIN app_user u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash(token)],
    );
    return user;
  }

  async logout(token: string): Promise<void> {
    await this.database.query('DELETE FROM session WHERE token_hash = $1', [tokenHash(token)]);
  }
}
