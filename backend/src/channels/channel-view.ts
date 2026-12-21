import type { RequestRow } from './channel-store';

const milliseconds = (from: bigint | null, to: bigint | null): number | null =>
  from === null || to === null ? null : Number(to - from) / 1e6;

const mark = (value: bigint | null): string | null => (value === null ? null : String(value));

/** The representation of a request, with the intervals of item O1.5. */
export function toChannelBooking(row: RequestRow) {
  return {
    id: row.request_id,
    request_id: row.request_id,
    state: row.state,
    room_type_id: row.room_type_id,
    check_in: row.check_in,
    nights: row.nights,
    reason: row.reason,
    booking_id: row.booking_id,
    marks: {
      received: String(row.received_ns),
      started: mark(row.started_ns),
      finished: mark(row.finished_ns),
      delivered: mark(row.delivered_ns),
    },
    timings_ms: {
      queue_wait: milliseconds(row.received_ns, row.started_ns),
      processing: milliseconds(row.started_ns, row.finished_ns),
      delivery_wait: milliseconds(row.finished_ns, row.delivered_ns),
    },
  };
}
