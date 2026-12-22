import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { startApi, type TestApi } from './api';
import { type Contract, loadContract } from './contract';

interface Booking {
  id: string;
  status: string;
  version: number;
  total_minor: number;
  prepayment_minor: number;
  guest_name: string;
}

interface Page {
  items: Booking[];
  next_cursor: string | null;
}

const GUEST = 'u-guest1';
const OTHER = 'u-guest2';

describe('bookings on PostgreSQL', () => {
  let api: TestApi;
  let contract: Contract;

  beforeAll(async () => {
    api = await startApi();
    contract = loadContract('web.openapi.yaml');
  });

  afterAll(async () => {
    await api.close();
  });

  const book = (body: object | string, user = GUEST) =>
    request(api.server())
      .post('/v1/bookings')
      .set(api.auth(user))
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send(body);
  const read = (path: string, user = GUEST) => request(api.server()).get(path).set(api.auth(user));
  const cancel = (id: string, user = GUEST) =>
    request(api.server()).post(`/v1/bookings/${id}/cancel`).set(api.auth(user));
  const stay = (room: string, nights = 2) => ({
    room_type_id: room,
    check_in: '2027-06-01',
    nights,
  });
  const create = async (room: string, user = GUEST) =>
    (await book(stay(room), user).expect(201)).body as Booking;
  const runOut = (id: string) =>
    api.db.query(`UPDATE booking SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);

  describe('POST /v1/bookings', () => {
    it('takes one room of every night and answers 201 with Location', async () => {
      const room = await api.roomType(3);
      const response = await book(stay(room, 3)).expect(201);
      contract.check('createBooking', response);
      const booking = response.body as Booking;
      expect(response.headers['location']).toBe(`/v1/bookings/${booking.id}`);
      expect(booking).toMatchObject({
        status: 'held',
        version: 1,
        total_minor: 1000 + 1001 + 1002,
        prepayment_minor: 1000,
        guest_name: 'Олена Коваль',
      });
      // visible to another connection, so committed before the answer
      expect(await api.available(room, '2027-06-01', 4)).toEqual([2, 2, 2, 3]);
    });

    it('takes no night at all when one of them is sold out', async () => {
      const room = await api.roomType(1);
      await book({ room_type_id: room, check_in: '2027-06-03', nights: 1 }).expect(201);
      const response = await book(stay(room, 4)).expect(409);
      contract.check('createBooking', response);
      expect(await api.available(room, '2027-06-01', 4)).toEqual([1, 1, 0, 1]);
    });

    it('refuses a closed night', async () => {
      const room = await api.roomType(2);
      await api.db.query(
        `UPDATE room_night SET closed = true WHERE room_type_id = $1 AND night = '2027-06-02'`,
        [room],
      );
      await book(stay(room)).expect(409);
      expect(await api.available(room, '2027-06-01', 2)).toEqual([2, 2]);
    });

    it('gives the last room to exactly one of 20 simultaneous requests', async () => {
      const room = await api.roomType(1);
      const statuses = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          // stays overlap without being equal, so the locks are taken on different ranges
          book({ room_type_id: room, check_in: `2027-06-0${1 + (i % 2)}`, nights: 3 }),
        ),
      ).then((responses) => responses.map((response) => response.status));
      expect(statuses.filter((status) => status === 201)).toHaveLength(1);
      expect(statuses.filter((status) => status === 409)).toHaveLength(19);
      const left = await api.available(room, '2027-06-01', 4);
      expect(left.filter((rooms) => rooms === 0)).toHaveLength(3);
    });

    it('keeps the nights when the booking cannot be stored', async () => {
      const room = await api.roomType(1);
      await api.db.query(`
        CREATE FUNCTION refuse_booking() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
        CREATE TRIGGER refuse BEFORE INSERT ON booking
          FOR EACH ROW EXECUTE FUNCTION refuse_booking()`);
      try {
        const response = await book(stay(room)).expect(500);
        expect(response.text).not.toContain('injected');
      } finally {
        await api.db.query('DROP TRIGGER refuse ON booking; DROP FUNCTION refuse_booking()');
      }
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    });

    it('answers 400 to broken JSON', async () => {
      const response = await book('{"room_type_id":').expect(400);
      contract.check('createBooking', response);
    });

    it.each([
      ['no nights', { nights: undefined }],
      ['nights as a string', { nights: '2' }],
      ['zero nights', { nights: 0 }],
      ['31 nights', { nights: 31 }],
      ['half a night', { nights: 1.5 }],
      ['an impossible date', { check_in: '2027-02-29' }],
      ['a date in the past', { check_in: '2020-01-01' }],
      ['dates that are not on sale', { check_in: '2027-07-10' }],
      ['an unknown field', { status: 'confirmed' }],
      ['an empty guest name', { guest_name: '  ' }],
    ])('answers 422 to %s', async (_name, change) => {
      const room = await api.roomType(1);
      const response = await book({ ...stay(room), ...change }).expect(422);
      contract.check('createBooking', response);
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    });

    it('answers 404 for a room type that does not exist', async () => {
      contract.check('createBooking', await book(stay('rt-missing')).expect(404));
    });

    it.each([undefined, 'u-nobody'])('answers 401 to the user %s', async (user) => {
      const pending = request(api.server()).post('/v1/bookings').send(stay('rt-attic'));
      const response = await (user ? pending.set(api.auth(user)) : pending).expect(401);
      contract.check('createBooking', response);
    });
  });

  describe('holds that run out', () => {
    it('reads as expired and frees the nights exactly once', async () => {
      const room = await api.roomType(1);
      const booking = await create(room);
      await book(stay(room)).expect(409);
      await runOut(booking.id);

      const stale = await read(`/v1/bookings/${booking.id}`).expect(200);
      expect(stale.body).toMatchObject({ status: 'expired', expires_at: null });

      const availability = () =>
        request(api.server()).get(
          `/v1/room-types/${room}/availability?from=2027-06-01&to=2027-06-03`,
        );
      await Promise.all([availability(), availability(), availability()]);
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
      const stored = await read(`/v1/bookings/${booking.id}`).expect(200);
      expect(stored.body).toMatchObject({ status: 'expired', version: 2 });
      await create(room);
    });

    it('cannot be cancelled afterwards', async () => {
      const room = await api.roomType(1);
      const booking = await create(room);
      await runOut(booking.id);
      contract.check('cancelBooking', await cancel(booking.id).expect(409));
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    });
  });

  describe('POST /v1/bookings/{id}/cancel', () => {
    it('returns the nights once, however often it is repeated', async () => {
      const room = await api.roomType(2);
      const booking = await create(room);
      await create(room);
      const responses = await Promise.all(Array.from({ length: 10 }, () => cancel(booking.id)));
      for (const response of responses) {
        contract.check('cancelBooking', response);
        expect(response.body).toMatchObject({ status: 'cancelled', version: 2 });
      }
      expect(await api.available(room, '2027-06-01', 2)).toEqual([1, 1]);
    });

    it('answers 404 to a foreign booking and leaves it alone', async () => {
      const room = await api.roomType(1);
      const booking = await create(room);
      const foreign = await cancel(booking.id, OTHER).expect(404);
      contract.check('cancelBooking', foreign);
      expect(await api.available(room, '2027-06-01', 2)).toEqual([0, 0]);
    });
  });

  describe('GET /v1/bookings/{id}', () => {
    it('shows a booking to its owner only', async () => {
      const room = await api.roomType(1);
      const booking = await create(room);
      contract.check('getBooking', await read(`/v1/bookings/${booking.id}`).expect(200));
      const foreign = await read(`/v1/bookings/${booking.id}`, OTHER).expect(404);
      const missing = await read('/v1/bookings/00000000-0000-0000-0000-000000000000', OTHER).expect(
        404,
      );
      contract.check('getBooking', foreign);
      expect((foreign.body as { detail: string }).detail).toBe(
        (missing.body as { detail: string }).detail,
      );
      await read('/v1/bookings/not-an-id').expect(404);
    });
  });

  describe('GET /v1/bookings', () => {
    const all = async (user: string, limit: number): Promise<string[]> => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const query: string = cursor ? `limit=${limit}&cursor=${cursor}` : `limit=${limit}`;
        const response: request.Response = await read(`/v1/bookings?${query}`, user).expect(200);
        contract.check('listBookings', response);
        const page = response.body as Page;
        expect(page.items.length).toBeLessThanOrEqual(limit);
        ids.push(...page.items.map((item) => item.id));
        cursor = page.next_cursor;
      } while (cursor);
      return ids;
    };

    it('pages through own bookings, newest first, also when times are equal', async () => {
      const room = await api.roomType(10);
      await api.db.query('DELETE FROM operation');
      await api.db.query('DELETE FROM booking_package');
      await api.db.query('DELETE FROM booking');
      for (let i = 0; i < 7; i += 1) {
        await create(room);
      }
      await create(room, OTHER);
      // two groups of equal times, one of them with microseconds
      await api.db.query(`
        UPDATE booking SET created_at = CASE WHEN id::text < '8'
          THEN timestamptz '2026-01-01 10:00:00.123456Z' ELSE timestamptz '2026-01-02 10:00:00Z' END`);
      const { rows } = await api.db.query<{ id: string }>(
        `SELECT id FROM booking WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
        [GUEST],
      );
      const expected = rows.map((row) => row.id);
      expect(expected).toHaveLength(7);
      expect(await all(GUEST, 2)).toEqual(expected);
      expect(await all(GUEST, 7)).toEqual(expected);
      expect(await all(OTHER, 50)).toHaveLength(1);
    });

    it.each(['abc', 'eyJ9', '', Buffer.from('["x","y"]').toString('base64url')])(
      'answers 400 to the damaged cursor %j',
      async (cursor) => {
        contract.check('listBookings', await read(`/v1/bookings?cursor=${cursor}`).expect(400));
      },
    );

    it.each(['0', '51', 'ten', '1.5'])('answers 422 to limit=%s', async (limit) => {
      contract.check('listBookings', await read(`/v1/bookings?limit=${limit}`).expect(422));
    });
  });

  describe('catalog', () => {
    it('lists hotels with their room types', async () => {
      const response = await request(api.server()).get('/v1/hotels').expect(200);
      contract.check('listHotels', response);
    });

    it('shows the nights of a half-open range', async () => {
      const room = await api.roomType(4);
      const url = `/v1/room-types/${room}/availability`;
      const response = await request(api.server())
        .get(`${url}?from=2027-06-01&to=2027-06-03`)
        .expect(200);
      contract.check('getAvailability', response);
      expect(response.body).toMatchObject({
        currency: 'UAH',
        nights: [
          { night: '2027-06-01', available: 4, price_minor: 1000, closed: false },
          { night: '2027-06-02', available: 4, price_minor: 1001, closed: false },
        ],
      });
      for (const query of [
        '',
        '?from=2027-06-03&to=2027-06-03',
        '?from=2027-06-01&to=2027-09-01',
      ]) {
        contract.check(
          'getAvailability',
          await request(api.server()).get(`${url}${query}`).expect(422),
        );
      }
      contract.check(
        'getAvailability',
        await request(api.server())
          .get('/v1/room-types/none/availability?from=2027-06-01&to=2027-06-02')
          .expect(404),
      );
    });
  });

  it('lets the pages of the client origin, and no other, call the API', async () => {
    const preflight = (origin: string) =>
      request(api.server())
        .options('/v1/bookings')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST');
    const allowed = await preflight('http://localhost:8081');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:8081');
    const other = await preflight('http://localhost:8082');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('has checked a response of every operation of the contract', () => {
    // GET /health is checked by the stand tests and the unit tests
    // the routes of login and access are checked by access.spec.ts
    // checked by prepayments.spec.ts, notifications.spec.ts, access.spec.ts and the stand tests
    const elsewhere = [
      ...['createPrepayment', 'getOperation', 'getHealth', 'getReady', 'getMe', 'login', 'logout'],
      ...['createWsTicket', 'listNotifications', 'getNotificationsHead'],
      'openNotificationChannel',
    ];
    expect(contract.uncovered().sort()).toEqual(
      ['closeRoomType', 'updateBooking', ...elsewhere].sort(),
    );
  });
});
