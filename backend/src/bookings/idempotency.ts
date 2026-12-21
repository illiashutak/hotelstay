import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { Database } from '../platform/database';
import { problem } from '../platform/problem';

export interface IdempotentRequest {
  userId: string;
  operation: string;
  key: string;
  fingerprint: string;
  ttlSeconds: number;
}

/** What is stored and repeated: the status and the body, or the explanation of a refusal. */
export interface Outcome {
  status: number;
  body: unknown;
}

/** The order of the fields is fixed here, so the order in the JSON of the client does not matter. */
export function fingerprint(values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function requireKey(value: unknown): string {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(value)) {
    throw problem(400, 'the Idempotency-Key header of 8 to 128 characters is required');
  }
  return value;
}

/**
 * Runs the operation at most once per (user, operation, key). The key, the change of the domain
 * and the stored response commit in one transaction, so after a crash either all of them exist
 * or none. A repeat gets the stored outcome; a refusal by the rules is an outcome too.
 */
export function runIdempotent(
  database: Database,
  request: IdempotentRequest,
  work: (client: PoolClient) => Promise<Outcome>,
): Promise<Outcome & { replayed: boolean }> {
  const { userId, operation, key } = request;
  const id = [userId, operation, key];
  return database.transaction(async (client) => {
    // held until the end of the transaction: a second request with this key does not wait
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked',
      [JSON.stringify(id)],
    );
    if (!lock.rows[0]?.locked) {
      throw problem(409, 'a request with this Idempotency-Key is still being processed', {
        'Retry-After': '1',
      });
    }
    // an expired key that the cleanup has not reached yet counts as absent
    await client.query(
      `DELETE FROM idempotency_key
        WHERE user_id = $1 AND operation = $2 AND key = $3 AND expires_at <= now()`,
      id,
    );
    const stored = await client.query<{ fingerprint: string; status: number; response: unknown }>(
      `SELECT fingerprint, status, response FROM idempotency_key
        WHERE user_id = $1 AND operation = $2 AND key = $3`,
      id,
    );
    const [previous] = stored.rows;
    if (previous) {
      if (previous.fingerprint !== request.fingerprint) {
        throw problem(422, 'this Idempotency-Key was used with another request body');
      }
      return { status: previous.status, body: previous.response, replayed: true };
    }

    await client.query(
      `INSERT INTO idempotency_key (user_id, operation, key, fingerprint, state, expires_at)
       VALUES ($1, $2, $3, $4, 'processing', now() + make_interval(secs => $5))`,
      [...id, request.fingerprint, request.ttlSeconds],
    );
    await client.query('SAVEPOINT work');
    let outcome: Outcome;
    try {
      outcome = await work(client);
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) {
        throw error;
      }
      // the refusal undoes the changes of the domain, but is remembered under the key
      await client.query('ROLLBACK TO SAVEPOINT work');
      outcome = { status: error.getStatus(), body: error.getResponse() };
    }
    await client.query(
      `UPDATE idempotency_key SET state = 'completed', status = $4, response = $5
        WHERE user_id = $1 AND operation = $2 AND key = $3`,
      [...id, outcome.status, JSON.stringify(outcome.body)],
    );
    return { ...outcome, replayed: false };
  });
}
