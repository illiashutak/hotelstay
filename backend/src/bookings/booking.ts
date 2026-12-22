import { minorToJson } from '../platform/money';

export type BookingStatus = 'held' | 'confirmed' | 'cancelled' | 'expired';

export interface BookingRow extends Record<string, unknown> {
  id: string;
  hotel_id: string;
  room_type_id: string;
  check_in: string;
  nights: number;
  guest_name: string;
  total_minor: bigint;
  prepayment_minor: bigint;
  currency: string;
  status: BookingStatus;
  version: number;
  created_at: Date;
  expires_at: Date | null;
  room_no: number | null;
  services_minor: bigint;
  packages: { id: string; name: string; amount_minor: number }[];
  cursor_time: string;
}

/**
 * Columns of BookingRow for `booking b JOIN room_type t`. A hold that has run out reads as
 * expired even before the row is changed. The time zone of the session is UTC.
 */
export const BOOKING_COLUMNS = `
  b.id, t.hotel_id, b.room_type_id, b.check_in, b.nights, b.guest_name, b.total_minor,
  b.prepayment_minor, b.currency, b.version, b.created_at, b.expires_at, b.room_no,
  coalesce(b.services_minor, 0) AS services_minor,
  (SELECT coalesce(json_agg(json_build_object('id', p.id, 'name', p.name,
                                              'amount_minor', bp.amount_minor) ORDER BY p.id), '[]')
     FROM booking_package bp JOIN service_package p ON p.id = bp.package_id
    WHERE bp.booking_id = b.id) AS packages,
  CASE WHEN b.status = 'held' AND b.expires_at <= now() THEN 'expired' ELSE b.status END AS status,
  b.created_at::text AS cursor_time`;

export function toBooking(row: BookingRow) {
  return {
    id: row.id,
    hotel_id: row.hotel_id,
    room_type_id: row.room_type_id,
    check_in: row.check_in,
    nights: row.nights,
    guest_name: row.guest_name,
    total_minor: minorToJson(row.total_minor),
    prepayment_minor: minorToJson(row.prepayment_minor),
    currency: row.currency,
    status: row.status,
    version: row.version,
    room_no: row.room_no,
    services_minor: minorToJson(row.services_minor),
    packages: row.packages,
    created_at: row.created_at.toISOString(),
    expires_at: row.status === 'held' ? (row.expires_at?.toISOString() ?? null) : null,
  };
}

export type Booking = ReturnType<typeof toBooking>;
