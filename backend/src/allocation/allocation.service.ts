/**
 * The resource of the coordinated role. Every write names the generation of its owner, and it is
 * checked here, in the transaction that changes the assignment and records the history: a check
 * in the coordinator alone cannot stop an owner that was paused after it.
 */
import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';
import { appendEvent } from '../platform/outbox';
import type { AssignedStay, Snapshot, Stay } from './allocate';

export interface Owner {
  owner: string;
  generation: number;
}

export interface AssignCommand extends Owner {
  bookingId: string;
  roomNo: number;
}

export type WriteResult =
  | { accepted: true; assignment_id: string | null }
  | { accepted: false; status: 409 | 422; reason: string };

interface Target extends Stay {
  source: 'site' | 'channel';
  guest_id: string | null;
  rooms: number;
}

/** A booking that needs a room: confirmed on the site, or taken by a partner channel. */
const BOOKINGS = `
  (SELECT b.id AS booking_id, 'site' AS source, b.room_type_id, b.check_in, b.nights,
          NULL::text AS guest_id
     FROM booking b WHERE b.status = 'confirmed'
   UNION ALL
   SELECT c.booking_id, 'channel', c.room_type_id, c.check_in, c.nights, r.guest_id
     FROM channel_booking c JOIN channel_request r USING (request_id))`;

/** Bookings one plan of the allocator takes. */
const BATCH = 500;

@Injectable()
export class AllocationService {
  constructor(
    private readonly database: Database,
    private readonly logger: JsonLogger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** A newer generation replaces the registered one; an older one never does. */
  register({ owner, generation }: Owner): Promise<boolean> {
    return this.database.transaction(async (client) => {
      const current = await this.current(client, 'FOR UPDATE');
      if (current.owner === owner && current.generation === generation) {
        return true;
      }
      const accepted = generation > current.generation;
      if (accepted) {
        await client.query(
          `UPDATE role_generation SET owner = $1, generation = $2, registered_at = now()
            WHERE role = 'assigner'`,
          [owner, generation],
        );
      }
      await client.query(
        `INSERT INTO operation_history (kind, owner, generation, accepted, reason)
         VALUES ('register', $1, $2, $3, $4)`,
        [owner, generation, accepted, accepted ? null : 'stale generation'],
      );
      this.logger.info('generation.registered', { owner, generation, accepted });
      return accepted;
    });
  }

  assign(command: AssignCommand): Promise<WriteResult> {
    return this.database.transaction(async (client) => {
      const fenced = this.config.fencing === 'on';
      if (fenced) {
        // a registration waits for this write, so none is accepted after a newer owner
        const current = await this.current(client, 'FOR SHARE');
        if (current.owner !== command.owner || current.generation !== command.generation) {
          return this.refuse(client, command, undefined, 409, 'stale generation');
        }
      }
      const [target] = (
        await client.query<Target>(
          `SELECT s.booking_id, s.source, s.room_type_id, s.check_in, s.nights, s.guest_id,
                  t.rooms
             FROM ${BOOKINGS} s JOIN room_type t ON t.id = s.room_type_id
            WHERE s.booking_id = $1`,
          [command.bookingId],
        )
      ).rows;
      if (!target) {
        return this.refuse(client, command, undefined, 422, 'no booking that needs a room');
      }
      if (command.roomNo > target.rooms) {
        return this.refuse(client, command, target, 422, 'no such room');
      }
      const [changed] = (
        await client.query<{ assignment_id: string }>(
          `INSERT INTO room_assignment
             (booking_id, source, room_type_id, room_no, check_in, nights, generation)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (booking_id) DO UPDATE
             SET room_no = EXCLUDED.room_no, assignment_id = EXCLUDED.assignment_id,
                 generation = EXCLUDED.generation, assigned_at = now()
           WHERE room_assignment.room_no <> EXCLUDED.room_no
           RETURNING assignment_id`,
          [
            target.booking_id,
            target.source,
            target.room_type_id,
            command.roomNo,
            target.check_in,
            target.nights,
            command.generation,
          ],
        )
      ).rows;
      await this.record(client, command, target, true, null);
      if (changed) {
        await appendEvent(client, {
          type: 'room.assigned',
          entityId: target.booking_id,
          entityVersion: 1,
          data: {
            assignment_id: changed.assignment_id,
            booking_id: target.booking_id,
            source: target.source,
            room_type_id: target.room_type_id,
            room_no: command.roomNo,
            check_in: target.check_in,
            guest_id: target.guest_id,
          },
        });
      }
      return { accepted: true, assignment_id: changed?.assignment_id ?? null };
    });
  }

  /** What the owner plans from: bookings without a room and the rooms taken around them. */
  async snapshot(): Promise<Snapshot> {
    const pending = await this.database.query<Stay & Record<string, unknown>>(
      `SELECT s.booking_id, s.room_type_id, s.check_in, s.nights FROM ${BOOKINGS} s
        WHERE NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.booking_id = s.booking_id)
        ORDER BY s.check_in, s.booking_id LIMIT ${BATCH}`,
    );
    if (pending.length === 0) {
      return { rooms: {}, pending, assigned: [] };
    }
    const types = [...new Set(pending.map((stay) => stay.room_type_id))];
    const rooms = await this.database.query<{ id: string; rooms: number }>(
      'SELECT id, rooms FROM room_type WHERE id = ANY($1)',
      [types],
    );
    const assigned = await this.database.query<AssignedStay & Record<string, unknown>>(
      `SELECT a.booking_id, a.room_type_id, a.room_no, a.check_in, a.nights
         FROM room_assignment a JOIN ${BOOKINGS} s ON s.booking_id = a.booking_id
        WHERE a.room_type_id = ANY($1) AND a.check_in + a.nights > $2`,
      [types, pending[0]!.check_in],
    );
    return { rooms: Object.fromEntries(rooms.map((r) => [r.id, r.rooms])), pending, assigned };
  }

  async history() {
    const [registered] = await this.database.query<{
      owner: string | null;
      generation: bigint;
    }>(`SELECT owner, generation FROM role_generation WHERE role = 'assigner'`);
    const operations = await this.database.query<HistoryRow>(
      `SELECT * FROM (SELECT * FROM operation_history ORDER BY seq DESC LIMIT 1000) last
        ORDER BY seq`,
    );
    return {
      registered: { owner: registered!.owner, generation: Number(registered!.generation) },
      operations: operations.map(toOperation),
    };
  }

  /** The invariant of the rooms, and no accepted write of an owner that was already replaced. */
  async check() {
    const doubleBooked = await this.database.query<{
      room_type_id: string;
      room_no: number;
      first: string;
      second: string;
    }>(
      `WITH active AS
         (SELECT a.* FROM room_assignment a JOIN ${BOOKINGS} s ON s.booking_id = a.booking_id)
       SELECT x.room_type_id, x.room_no, x.booking_id AS first, y.booking_id AS second
         FROM active x JOIN active y
           ON y.room_type_id = x.room_type_id AND y.room_no = x.room_no
          AND y.booking_id > x.booking_id
          AND y.check_in < x.check_in + x.nights AND x.check_in < y.check_in + y.nights
        ORDER BY x.room_type_id, x.room_no LIMIT 100`,
    );
    const stale = await this.database.query<HistoryRow>(
      `SELECT h.* FROM operation_history h
        WHERE h.kind = 'assign' AND h.accepted AND h.generation <
              (SELECT max(r.generation) FROM operation_history r
                WHERE r.kind = 'register' AND r.accepted AND r.seq < h.seq)
        ORDER BY h.seq LIMIT 100`,
    );
    return {
      ok: doubleBooked.length === 0 && stale.length === 0,
      double_booked: doubleBooked.map((row) => ({
        room_type_id: row.room_type_id,
        room_no: row.room_no,
        booking_ids: [row.first, row.second],
      })),
      stale_accepted: stale.map(toOperation),
    };
  }

  private async current(client: PoolClient, lock: 'FOR UPDATE' | 'FOR SHARE') {
    const [row] = (
      await client.query<{ owner: string | null; generation: bigint }>(
        `SELECT owner, generation FROM role_generation WHERE role = 'assigner' ${lock}`,
      )
    ).rows;
    return { owner: row!.owner, generation: Number(row!.generation) };
  }

  private async refuse(
    client: PoolClient,
    command: AssignCommand,
    target: Target | undefined,
    status: 409 | 422,
    reason: string,
  ): Promise<WriteResult> {
    // the refusal is part of the history, so the transaction commits
    await this.record(client, command, target, false, reason);
    this.logger.info('write.rejected', {
      owner: command.owner,
      generation: command.generation,
      booking_id: command.bookingId,
      reason,
    });
    return { accepted: false, status, reason };
  }

  private async record(
    client: PoolClient,
    command: AssignCommand,
    target: Target | undefined,
    accepted: boolean,
    reason: string | null,
  ): Promise<void> {
    await client.query(
      `INSERT INTO operation_history
         (kind, owner, generation, booking_id, room_type_id, room_no, accepted, reason)
       VALUES ('assign', $1, $2, $3,
               coalesce($4, (SELECT room_type_id FROM room_assignment WHERE booking_id = $3)),
               $5, $6, $7)`,
      [
        command.owner,
        command.generation,
        command.bookingId,
        target?.room_type_id ?? null,
        command.roomNo,
        accepted,
        reason,
      ],
    );
  }
}

interface HistoryRow extends Record<string, unknown> {
  seq: bigint;
  kind: 'register' | 'assign';
  owner: string;
  generation: bigint;
  booking_id: string | null;
  room_type_id: string | null;
  room_no: number | null;
  accepted: boolean;
  reason: string | null;
  at: Date;
}

function toOperation(row: HistoryRow) {
  return {
    ...row,
    seq: Number(row.seq),
    generation: Number(row.generation),
    at: row.at.toISOString(),
  };
}
