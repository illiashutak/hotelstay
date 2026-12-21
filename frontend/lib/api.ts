/**
 * The client of the Web API. Only the fields declared here are read, so a response with
 * additional fields works as before.
 */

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
  expires_at: string | null;
}

export interface NewBooking {
  room_type_id: string;
  check_in: string;
  nights: number;
  guest_name?: string;
}

/** Problem Details (RFC 9457) and the request id to quote when reporting a fault. */
export interface Problem {
  status: number;
  title: string;
  detail: string | undefined;
  requestId: string | null;
}

export class ApiError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem) {
    super(problem.detail ?? problem.title);
    this.problem = problem;
  }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function createApi(
  baseUrl: string,
  userId: string,
  send: Fetch = (url, init) => fetch(url, init),
) {
  async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = { 'X-User-Id': userId };
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await send(`${baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new ApiError({
        status: 0,
        title: 'Сервер недоступний',
        detail: 'Відповіді немає: перевірте, чи запущено стенд.',
        requestId: null,
      });
    }
    if (!response.ok) {
      throw new ApiError(await readProblem(response));
    }
    return (await response.json()) as T;
  }

  return {
    async hotels(): Promise<Hotel[]> {
      return (await call<{ items: Hotel[] }>('/v1/hotels')).items;
    },

    async availability(roomTypeId: string, from: string, to: string): Promise<Night[]> {
      const query = new URLSearchParams({ from, to }).toString();
      const path = `/v1/room-types/${encodeURIComponent(roomTypeId)}/availability?${query}`;
      return (await call<{ nights: Night[] }>(path)).nights;
    },

    book(booking: NewBooking): Promise<Booking> {
      return call<Booking>('/v1/bookings', { method: 'POST', body: booking });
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

async function readProblem(response: Response): Promise<Problem> {
  // a proxy between the client and the service may answer with something else than JSON
  const body = (await response.json().catch(() => ({}))) as Partial<Problem>;
  return {
    status: response.status,
    title: typeof body.title === 'string' ? body.title : response.statusText,
    detail: typeof body.detail === 'string' ? body.detail : undefined,
    requestId: response.headers.get('x-request-id'),
  };
}
