import { isDate } from '../platform/dates';
import { problem } from '../platform/problem';

export interface ChannelBookingInput {
  requestId: string;
  roomTypeId: string;
  checkIn: string;
  nights: number;
}

const FIELDS = ['request_id', 'room_type_id', 'check_in', 'nights'];
export const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;

/** The request body of POST /v1/channel-bookings, as the contract describes it. */
export function parseChannelBooking(body: unknown): ChannelBookingInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw problem(422, 'the body must be a JSON object');
  }
  const fields = body as Record<string, unknown>;
  const unknownField = Object.keys(fields).find((name) => !FIELDS.includes(name));
  if (unknownField !== undefined) {
    throw problem(422, `unknown field ${unknownField}`);
  }
  const { request_id: requestId, room_type_id: roomTypeId, check_in: checkIn, nights } = fields;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
    throw problem(422, 'request_id must be 1 to 64 letters, digits or . _ : -');
  }
  if (
    typeof roomTypeId !== 'string' ||
    roomTypeId === '' ||
    roomTypeId.length > 64 ||
    // PostgreSQL cannot store a NUL
    roomTypeId.includes('\u0000')
  ) {
    throw problem(422, 'room_type_id must be a string of 1 to 64 characters');
  }
  if (!isDate(checkIn)) {
    throw problem(422, 'check_in must be a date written as YYYY-MM-DD');
  }
  if (typeof nights !== 'number' || !Number.isInteger(nights) || nights < 1 || nights > 30) {
    throw problem(422, 'nights must be an integer from 1 to 30');
  }
  return { requestId, roomTypeId, checkIn, nights };
}
