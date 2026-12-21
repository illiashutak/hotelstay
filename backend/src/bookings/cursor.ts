import { problem } from '../platform/problem';

/** Position in the list of bookings: the sort key of the last row that was returned. */
export interface Position {
  /** created_at as PostgreSQL wrote it: a Date would drop the microseconds. */
  createdAt: string;
  id: string;
}

const TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?\+00$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeCursor(position: Position): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.id])).toString('base64url');
}

export function decodeCursor(cursor: string): Position {
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    parts = undefined;
  }
  if (Array.isArray(parts) && parts.length === 2) {
    const [createdAt, id] = parts as unknown[];
    if (typeof createdAt === 'string' && typeof id === 'string' && UUID.test(id)) {
      const position = { createdAt, id };
      // encoding it again must give the same text: rejects a cursor with anything added
      if (isTime(createdAt) && encodeCursor(position) === cursor) {
        return position;
      }
    }
  }
  throw problem(400, 'the cursor is damaged');
}

function isTime(value: string): boolean {
  if (!TIME.test(value)) {
    return false;
  }
  const iso = `${value.slice(0, 10)}T${value.slice(11, 19)}`;
  const time = Date.parse(`${iso}Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(iso);
}
