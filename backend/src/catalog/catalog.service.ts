import { Injectable } from '@nestjs/common';
import { expireHolds } from '../bookings/expire-holds';
import { Database } from '../platform/database';
import { daysBetween, isDate } from '../platform/dates';
import { minorToJson } from '../platform/money';
import { problem } from '../platform/problem';

const MAX_RANGE_NIGHTS = 62;

export interface Hotel {
  id: string;
  name: string;
  tz: string;
  currency: string;
  check_in_time: string;
  room_types: { id: string; name: string; rooms: number }[];
}

export interface Availability {
  room_type_id: string;
  currency: string;
  nights: { night: string; available: number; price_minor: number; closed: boolean }[];
}

@Injectable()
export class CatalogService {
  constructor(private readonly database: Database) {}

  async hotels(): Promise<Hotel[]> {
    return this.database.query<Hotel & Record<string, unknown>>(
      `SELECT h.id, h.name, h.tz, h.currency, to_char(h.check_in_time, 'HH24:MI') AS check_in_time,
              coalesce(json_agg(json_build_object('id', t.id, 'name', t.name, 'rooms', t.rooms)
                       ORDER BY t.id) FILTER (WHERE t.id IS NOT NULL), '[]') AS room_types
         FROM hotel h LEFT JOIN room_type t ON t.hotel_id = h.id
        GROUP BY h.id
        ORDER BY h.id`,
    );
  }

  async availability(roomTypeId: string, from: unknown, to: unknown): Promise<Availability> {
    if (!isDate(from) || !isDate(to)) {
      throw problem(422, 'from and to must be dates written as YYYY-MM-DD');
    }
    const length = daysBetween(from, to);
    if (length < 1 || length > MAX_RANGE_NIGHTS) {
      throw problem(422, `to must be 1 to ${MAX_RANGE_NIGHTS} days after from`);
    }
    const [roomType] = await this.database.query<{ currency: string }>(
      `SELECT h.currency FROM room_type t JOIN hotel h ON h.id = t.hotel_id WHERE t.id = $1`,
      [roomTypeId],
    );
    if (!roomType) {
      throw problem(404, 'no such room type');
    }
    await expireHolds(this.database, roomTypeId);
    const nights = await this.database.query<{
      night: string;
      available: number;
      price_minor: bigint;
      closed: boolean;
    }>(
      `SELECT night, available, price_minor, closed FROM room_night
        WHERE room_type_id = $1 AND night >= $2::date AND night < $3::date ORDER BY night`,
      [roomTypeId, from, to],
    );
    return {
      room_type_id: roomTypeId,
      currency: roomType.currency,
      nights: nights.map((row) => ({ ...row, price_minor: minorToJson(row.price_minor) })),
    };
  }
}
