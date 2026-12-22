/**
 * The Web side of an assignment: the allocator of DPC decides the room in its own table, and the
 * guest learns it here, once for every assignment id.
 */
import { Injectable } from '@nestjs/common';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';
import { notify } from '../notifications/notify';
import { appendEvent, type DomainEvent } from '../platform/outbox';

export const ROOM_ASSIGNED_HANDLER = 'room-assignment';

interface Assignment {
  assignment_id: string;
  booking_id: string;
  source: 'site' | 'channel';
  room_type_id: string;
  room_no: number;
  check_in: string;
  guest_id: string | null;
}

@Injectable()
export class RoomAssignmentHandler {
  constructor(
    private readonly database: Database,
    private readonly logger: JsonLogger,
  ) {}

  async handle(event: DomainEvent): Promise<void> {
    const assignment = event.data as unknown as Assignment;
    const applied = await this.database.transaction(async (client) => {
      const mark = await client.query(
        `INSERT INTO processed_message (handler, event_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [ROOM_ASSIGNED_HANDLER, assignment.assignment_id],
      );
      if (mark.rowCount === 0) {
        return false;
      }
      let userId: string | null;
      let version = 1;
      if (assignment.source === 'site') {
        const [booking] = (
          await client.query<{ user_id: string; version: number }>(
            `UPDATE booking SET room_no = $2, version = version + 1
              WHERE id = $1 AND status = 'confirmed'
              RETURNING user_id, version`,
            [assignment.booking_id, assignment.room_no],
          )
        ).rows;
        if (!booking) {
          return false; // cancelled meanwhile: there is nobody to give the room to
        }
        ({ user_id: userId, version } = booking);
      } else {
        // a partner booking is not the Web's: its guest only hears about the room
        const [user] = (
          await client.query<{ id: string }>('SELECT id FROM app_user WHERE id = $1', [
            assignment.guest_id,
          ])
        ).rows;
        userId = user?.id ?? null;
      }
      const data = {
        booking_id: assignment.booking_id,
        room_type_id: assignment.room_type_id,
        room_no: assignment.room_no,
        check_in: assignment.check_in,
      };
      await appendEvent(client, {
        type: 'room.ready',
        entityId: assignment.booking_id,
        entityVersion: version,
        data,
      });
      if (userId) {
        await notify(client, userId, 'room.ready', data);
      }
      return true;
    });
    this.logger.info('room.applied', {
      assignment_id: assignment.assignment_id,
      booking_id: assignment.booking_id,
      applied,
    });
  }
}
