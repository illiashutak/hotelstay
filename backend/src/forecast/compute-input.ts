import { problem } from '../platform/problem';
import { type Mode, type Problem, reference, type Split } from './integrate.worker';

export interface ComputeRequest {
  problem: Problem;
  workers: number;
  mode: Mode;
  split: Split;
}

const MAX_PARTS = 2_000_000_000;
/** Rooms of the hotel «Дніпро» in the demo data. */
const DEFAULT_ROOMS = 506;

const FIELDS = ['a', 'b', 'n', 'workers', 'method', 'order', 'mode', 'split', 'function', 'rooms'];

export function parseComputeRequest(body: unknown): ComputeRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw problem(422, 'the body must be a JSON object');
  }
  const fields = body as Record<string, unknown>;
  const unknownField = Object.keys(fields).find((name) => !FIELDS.includes(name));
  if (unknownField !== undefined) {
    throw problem(422, `unknown field ${unknownField}`);
  }
  const { a, b } = fields;
  if (typeof a !== 'number' || typeof b !== 'number' || !(a < b)) {
    throw problem(422, 'a and b must be numbers, a less than b');
  }
  const parsed: Problem = {
    a,
    b,
    n: integer(fields['n'], 'n', MAX_PARTS),
    rooms: integer(fields['rooms'] ?? DEFAULT_ROOMS, 'rooms', 1_000_000),
    fn: choice(fields['function'], 'function', ['rooms', 'exp']),
    method: choice(fields['method'], 'method', ['midpoint', 'trapezoid', 'simpson']),
    order: choice(fields['order'], 'order', ['ascending', 'descending']),
  };
  const workers = fields['workers'];
  if (workers !== 1 && workers !== 2 && workers !== 4) {
    throw problem(422, 'workers must be 1, 2 or 4');
  }
  if (!Number.isFinite(reference(parsed))) {
    throw problem(422, 'the integral over [a, b] is too large for a double');
  }
  return {
    problem: parsed,
    workers,
    mode: choice(fields['mode'], 'mode', ['local', 'none', 'lock']),
    split: choice(fields['split'], 'split', ['block', 'cyclic']),
  };
}

function integer(value: unknown, name: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw problem(422, `${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

/** The first allowed value is the default. */
function choice<T extends string>(value: unknown, name: string, allowed: readonly [T, ...T[]]): T {
  if (value === undefined) {
    return allowed[0];
  }
  if (!allowed.includes(value as T)) {
    throw problem(422, `${name} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}
