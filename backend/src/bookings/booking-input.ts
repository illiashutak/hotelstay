import { isDate } from '../platform/dates';
import { problem } from '../platform/problem';

export const MAX_NIGHTS = 30;

export interface CreateBooking {
  roomTypeId: string;
  checkIn: string;
  nights: number;
  guestName: string | undefined;
  /** Sorted; empty for a booking without services, as every request of the previous client. */
  packageIds: string[];
}

const FIELDS = ['room_type_id', 'check_in', 'nights', 'guest_name', 'package_ids'];
const MAX_PACKAGES = 10;

/**
 * The body of PATCH /v1/bookings/{id}: only the name of the guest may change. The owner, the
 * status and the version belong to the server.
 */
export function parseBookingChange(body: unknown): { guestName: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw problem(422, 'the body must be a JSON object');
  }
  const { guest_name: guestName, ...rest } = body as Record<string, unknown>;
  const [forbidden] = Object.keys(rest);
  if (forbidden !== undefined) {
    throw problem(422, `field ${forbidden} cannot be changed`);
  }
  if (!isGuestName(guestName)) {
    throw problem(422, 'guest_name must be a string of 1 to 200 characters');
  }
  return { guestName };
}

/** The request body of POST /v1/bookings, as the contract describes it. */
export function parseCreateBooking(body: unknown): CreateBooking {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw problem(422, 'the body must be a JSON object');
  }
  const fields = body as Record<string, unknown>;
  const unknownField = Object.keys(fields).find((name) => !FIELDS.includes(name));
  if (unknownField !== undefined) {
    throw problem(422, `unknown field ${unknownField}`);
  }
  const { room_type_id: roomTypeId, check_in: checkIn, nights, guest_name: guestName } = fields;
  if (typeof roomTypeId !== 'string' || roomTypeId === '') {
    throw problem(422, 'room_type_id must be a non-empty string');
  }
  if (!isDate(checkIn)) {
    throw problem(422, 'check_in must be a date written as YYYY-MM-DD');
  }
  if (
    typeof nights !== 'number' ||
    !Number.isInteger(nights) ||
    nights < 1 ||
    nights > MAX_NIGHTS
  ) {
    throw problem(422, `nights must be an integer from 1 to ${MAX_NIGHTS}`);
  }
  if (guestName !== undefined && !isGuestName(guestName)) {
    throw problem(422, 'guest_name must be a string of 1 to 200 characters');
  }
  const { package_ids: packageIds = [] } = fields;
  if (
    !Array.isArray(packageIds) ||
    packageIds.length > MAX_PACKAGES ||
    !packageIds.every((id) => typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id)) ||
    new Set(packageIds).size !== packageIds.length
  ) {
    throw problem(422, `package_ids must be up to ${MAX_PACKAGES} different package ids`);
  }
  return { roomTypeId, checkIn, nights, guestName, packageIds: (packageIds as string[]).sort() };
}

function isGuestName(value: unknown): value is string {
  // counted in characters, as PostgreSQL does; a NUL cannot be stored
  return (
    typeof value === 'string' &&
    !value.includes('\u0000') &&
    value.trim() !== '' &&
    [...value].length <= 200
  );
}
