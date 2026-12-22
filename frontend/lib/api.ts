/**
 * The client of the Web API. Only the fields declared here are read, so a response with
 * additional fields works as before.
 */

import { DEFAULT_POLICY, type RetryPolicy, withRetries } from './retry.ts';

export interface RoomType {
  id: string;
  name: string;
  rooms: number;
}

export interface Hotel {
  id: string;
  name: string;
  currency: string;
  check_in_time: string;
  tz: string;
  room_types: RoomType[];
  packages?: { id: string; name: string; price_minor: number; per_night: boolean }[];
}

export interface Night {
  night: string;
  available: number;
  price_minor: number;
  closed: boolean;
}

export interface Booking {
  id: string;
  room_type_id: string;
  check_in: string;
  nights: number;
  guest_name: string;
  total_minor: number;
  prepayment_minor: number;
  currency: string;
  status: string;
  /** Set when the allocator has given the booking a room. */
  room_no?: number | null;
  /** Price of the service packages, already inside total_minor. */
  services_minor?: number;
  packages?: { id: string; name: string; amount_minor: number }[];
  expires_at: string | null;
}

export interface User {
  id: string;
  name: string;
  role: 'user' | 'staff';
}

export interface Session {
  access_token: string;
  expires_at: string;
}

export interface Closing {
  closed_nights: number;
  affected_bookings: number;
}

export type OperationStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface Operation {
  id: string;
  status: OperationStatus;
  result: { reason?: string; refund_required?: boolean } | null;
}

/** An operation as it was read, with the pause the server asks for before the next look. */
export interface OperationState {
  operation: Operation;
  retryAfter?: number;
}

export interface Notification {
  position: number;
  kind: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface NewBooking {
  room_type_id: string;
  check_in: string;
  nights: number;
  guest_name?: string;
  package_ids?: string[];
}

/** Problem Details (RFC 9457) and the request id to quote when reporting a fault. */
export interface Problem {
  status: number;
  title: string;
  detail: string | undefined;
  requestId: string | null;
  /** Retry-After of the answer, in seconds. */
  retryAfter?: number;
}

export class ApiError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.detail ?? problem.title);
    this.problem = problem;
  }
}

const UNKNOWN_BOOKING =
  'Сервер не підтвердив, чи створено бронювання. Натисніть «Забронювати» ще раз із тими ' +
  'самими даними: повтор матиме той самий ключ і не створить другого бронювання.';
const UNKNOWN_PREPAYMENT =
  'Сервер не підтвердив, чи почато передоплату. Натисніть «Передоплатити» ще раз: повтор ' +
  'матиме той самий ключ і не почне другої.';

/** The attempts ran out: what was asked for may or may not have happened. */
export class ResultUnknownError extends ApiError {
  constructor(last: Problem, detail = UNKNOWN_BOOKING) {
    super({
      status: last.status,
      title: 'Результат невідомий',
      detail,
      requestId: last.requestId,
    });
  }
}

/** The shortest pause before repeating a booking, or undefined if its outcome is final. */
function retryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof ApiError)) {
    return undefined;
  }
  const { status, retryAfter } = error.problem;
  const unanswered = [0, 500, 502, 503, 504].includes(status);
  // 409 with Retry-After: the first attempt is still being processed
  const later = status === 429 || (status === 409 && retryAfter !== undefined);
  return unanswered || later ? (retryAfter ?? 0) * 1000 : undefined;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function createApi(
  baseUrl: string,
  token: string | undefined,
  send: Fetch = (url, init) => fetch(url, init),
  policy: RetryPolicy = DEFAULT_POLICY,
) {
  interface Init {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }

  async function exchange<T>(
    path: string,
    init: Init = {},
  ): Promise<{ body: T; retryAfter?: number }> {
    const headers: Record<string, string> = {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    };
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await send(`${baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } catch {
      throw noAnswer();
    }
    if (!response.ok) {
      throw new ApiError(await readProblem(response));
    }
    if (response.status === 204) {
      return { body: undefined as T };
    }
    try {
      return { body: (await response.json()) as T, ...retryAfterHeader(response) };
    } catch {
      // the connection broke in the middle of the answer
      throw noAnswer();
    }
  }

  async function call<T>(path: string, init: Init = {}): Promise<T> {
    return (await exchange<T>(path, init)).body;
  }

  const state = ({ body, ...pause }: { body: Operation; retryAfter?: number }): OperationState => ({
    operation: body,
    ...pause,
  });

  return {
    login(login: string, password: string): Promise<Session> {
      return call<Session>('/v1/auth/login', { method: 'POST', body: { login, password } });
    },

    logout(): Promise<void> {
      return call<void>('/v1/auth/logout', { method: 'POST' });
    },

    me(): Promise<User> {
      return call<User>('/v1/me');
    },

    booking(id: string): Promise<Booking> {
      return call<Booking>(`/v1/bookings/${encodeURIComponent(id)}`);
    },

    /** A function of the staff: the server refuses everyone else. */
    closeRoomType(id: string, from: string, to: string): Promise<Closing> {
      return call<Closing>(`/v1/room-types/${encodeURIComponent(id)}/close`, {
        method: 'POST',
        body: { from, to },
      });
    },

    async hotels(): Promise<Hotel[]> {
      return (await call<{ items: Hotel[] }>('/v1/hotels')).items;
    },

    async availability(roomTypeId: string, from: string, to: string): Promise<Night[]> {
      const query = new URLSearchParams({ from, to }).toString();
      const path = `/v1/room-types/${encodeURIComponent(roomTypeId)}/availability?${query}`;
      return (await call<{ nights: Night[] }>(path)).nights;
    },

    /** Every attempt carries the same key, so the booking is made at most once. */
    book(booking: NewBooking, idempotencyKey: string): Promise<Booking> {
      return withRetries(
        (signal) =>
          call<Booking>('/v1/bookings', {
            method: 'POST',
            body: booking,
            headers: { 'Idempotency-Key': idempotencyKey },
            signal,
          }),
        retryAfterMs,
        (error) => new ResultUnknownError((error as ApiError).problem),
        policy,
      );
    },

    /** Starts a prepayment; every attempt carries the same key, so it starts at most once. */
    prepay(bookingId: string, idempotencyKey: string): Promise<OperationState> {
      return withRetries(
        async (signal) =>
          state(
            await exchange<Operation>(`/v1/bookings/${encodeURIComponent(bookingId)}/prepayments`, {
              method: 'POST',
              headers: { 'Idempotency-Key': idempotencyKey },
              signal,
            }),
          ),
        retryAfterMs,
        (error) => new ResultUnknownError((error as ApiError).problem, UNKNOWN_PREPAYMENT),
        policy,
      );
    },

    async operation(id: string): Promise<OperationState> {
      return state(await exchange<Operation>(`/v1/operations/${encodeURIComponent(id)}`));
    },

    async notificationsHead(): Promise<number> {
      return (await call<{ position: number }>('/v1/me/notifications/head')).position;
    },

    async notifications(after: number): Promise<Notification[]> {
      const query = new URLSearchParams({ after: String(after), limit: '100' }).toString();
      return (await call<{ items: Notification[] }>(`/v1/me/notifications?${query}`)).items;
    },

    /** A one-time ticket of the WebSocket channel. */
    async wsTicket(): Promise<string> {
      return (await call<{ ticket: string }>('/v1/ws-tickets', { method: 'POST' })).ticket;
    },

    cancel(id: string): Promise<Booking> {
      return call<Booking>(`/v1/bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    },

    /** Every page of the list: follows next_cursor to its end. */
    async bookings(pageSize = 50): Promise<Booking[]> {
      const all: Booking[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(pageSize) });
        if (cursor) {
          query.set('cursor', cursor);
        }
        const page: { items: Booking[]; next_cursor?: string | null } = await call(
          `/v1/bookings?${query.toString()}`,
        );
        all.push(...page.items);
        cursor = page.next_cursor ?? null;
      } while (cursor);
      return all;
    },
  };
}

export type Api = ReturnType<typeof createApi>;

function noAnswer(): ApiError {
  return new ApiError({
    status: 0,
    title: 'Сервер недоступний',
    detail: 'Відповіді немає: перевірте, чи запущено стенд.',
    requestId: null,
  });
}

async function readProblem(response: Response): Promise<Problem> {
  // a proxy between the client and the service may answer with something else than JSON
  const body = (await response.json().catch(() => ({}))) as Partial<Problem>;
  return {
    status: response.status,
    title: typeof body.title === 'string' ? body.title : response.statusText,
    detail: typeof body.detail === 'string' ? body.detail : undefined,
    requestId: response.headers.get('x-request-id'),
    ...retryAfterHeader(response),
  };
}

function retryAfterHeader(response: Response): { retryAfter?: number } {
  const value = response.headers.get('retry-after');
  return value !== null && /^[0-9]+$/.test(value) ? { retryAfter: Number(value) } : {};
}
