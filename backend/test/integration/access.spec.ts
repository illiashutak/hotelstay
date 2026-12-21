import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { startApi, startApp, type TestApi } from './api';
import { type Contract, loadContract } from './contract';

interface Booking {
  id: string;
}

describe('login and access', () => {
  let api: TestApi;
  let second: NestExpressApplication;
  let contract: Contract;

  beforeAll(async () => {
    api = await startApi();
    second = await startApp({ ROLE: 'api', INSTANCE: 'second' });
    contract = loadContract('web.openapi.yaml');
  });

  afterAll(async () => {
    await second.close();
    await api.close();
  });

  const http = (app = api.app) => request(app.getHttpServer());
  const login = (body: object) => http().post('/v1/auth/login').send(body);
  const token = async (user = 'guest1') =>
    (
      (await login({ login: user, password: `${user}-pass` }).expect(200)).body as {
        access_token: string;
      }
    ).access_token;
  const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });
  const book = async (room: string, user = 'u-guest1') =>
    (
      await http()
        .post('/v1/bookings')
        .set(api.auth(user))
        .set('Idempotency-Key', randomUUID())
        .send({ room_type_id: room, check_in: '2027-06-01', nights: 2 })
        .expect(201)
    ).body as Booking;

  describe('POST /v1/auth/login and logout', () => {
    it('opens a session that both instances know, until logout', async () => {
      const response = await login({ login: 'guest1', password: 'guest1-pass' }).expect(200);
      contract.check('login', response);
      const { access_token: value } = response.body as { access_token: string };

      const me = await http(second).get('/v1/me').set(bearer(value)).expect(200);
      contract.check('getMe', me);
      expect(me.body).toEqual({ id: 'u-guest1', name: 'Олена Коваль', role: 'user' });

      contract.check('logout', await http(second).post('/v1/auth/logout').set(bearer(value)));
      contract.check('getMe', await http().get('/v1/me').set(bearer(value)).expect(401));
      await http().post('/v1/auth/logout').set(bearer(value)).expect(401);
    });

    it('stores neither the password nor the token', async () => {
      const value = await token();
      const { rows } = await api.db.query(
        `SELECT (SELECT count(*) FROM session WHERE token_hash = $1)::int AS by_value,
                (SELECT count(*) FROM app_user WHERE password_hash LIKE 'scrypt$%')::int AS hashed,
                (SELECT count(*) FROM app_user)::int AS users`,
        [value],
      );
      expect(rows[0]).toEqual({ by_value: 0, hashed: 3, users: 3 });
    });

    it('ends a session when its time runs out', async () => {
      const value = await token('guest2');
      await api.db.query(`UPDATE session SET expires_at = now() WHERE user_id = 'u-guest2'`);
      await http().get('/v1/me').set(bearer(value)).expect(401);
    });

    it('refuses wrong credentials alike and a malformed body', async () => {
      const wrong = await login({ login: 'guest1', password: 'no' }).expect(401);
      const unknown = await login({ login: 'nobody', password: 'no' }).expect(401);
      contract.check('login', wrong);
      expect((unknown.body as { detail: string }).detail).toBe(
        (wrong.body as { detail: string }).detail,
      );
      for (const body of [{}, { login: 'guest1' }, { login: 'guest1', password: 1 }]) {
        contract.check('login', await login(body).expect(422));
      }
      const broken = http().post('/v1/auth/login').set('Content-Type', 'application/json');
      contract.check('login', await broken.send('{').expect(400));
    });

    it('no longer accepts X-User-Id', async () => {
      await http().get('/v1/bookings').set('X-User-Id', 'u-guest1').expect(401);
      await http().get('/v1/me').set('X-User-Id', 'u-guest1').expect(401);
    });
  });

  describe('objects of other users', () => {
    it('look exactly like missing ones, for reading and every change', async () => {
      const room = await api.roomType(2);
      const booking = await book(room);
      // sessions of guest2 were ended by the test of expiry
      const other = bearer(await token('guest2'));
      for (const id of [booking.id, randomUUID()]) {
        const answers = [
          await http().get(`/v1/bookings/${id}`).set(other),
          await http().patch(`/v1/bookings/${id}`).set(other).send({ guest_name: 'X' }),
          await http().post(`/v1/bookings/${id}/cancel`).set(other),
        ];
        expect(answers.map((a) => [a.status, (a.body as { detail: string }).detail])).toEqual(
          Array(3).fill([404, 'no such booking']),
        );
      }
      const list = await http().get('/v1/bookings?limit=50').set(other).expect(200);
      expect((list.body as { items: Booking[] }).items.map((item) => item.id)).not.toContain(
        booking.id,
      );
      // the staff role gives no access to a guest's booking either
      await http().get(`/v1/bookings/${booking.id}`).set(api.auth('u-staff')).expect(404);
    });

    it('PATCH changes the name of the guest and refuses every other field', async () => {
      const room = await api.roomType(1);
      const booking = await book(room);
      const patch = (body: object) =>
        http().patch(`/v1/bookings/${booking.id}`).set(api.auth('u-guest1')).send(body);

      const changed = await patch({ guest_name: 'Марія Мельник' }).expect(200);
      contract.check('updateBooking', changed);
      expect(changed.body).toMatchObject({ guest_name: 'Марія Мельник', version: 2 });

      for (const body of [
        { guest_name: 'X', user_id: 'u-guest2' },
        { status: 'confirmed' },
        { version: 7 },
        { nights: 5 },
        { guest_name: '  ' },
      ]) {
        contract.check('updateBooking', await patch(body).expect(422));
      }
      const stored = await http()
        .get(`/v1/bookings/${booking.id}`)
        .set(api.auth('u-guest1'))
        .expect(200);
      expect(stored.body).toMatchObject({
        guest_name: 'Марія Мельник',
        status: 'held',
        version: 2,
      });

      await http().post(`/v1/bookings/${booking.id}/cancel`).set(api.auth('u-guest1')).expect(200);
      contract.check('updateBooking', await patch({ guest_name: 'Z' }).expect(409));
    });
  });

  describe('POST /v1/room-types/{id}/close', () => {
    const range = { from: '2027-06-02', to: '2027-06-04' };
    const close = (room: string, user: string, body: object = range) =>
      http().post(`/v1/room-types/${room}/close`).set(api.auth(user)).send(body);

    it('is refused without the staff role and changes nothing', async () => {
      const room = await api.roomType(1);
      contract.check('closeRoomType', await close(room, 'u-guest1').expect(403));
      await http().post(`/v1/room-types/${room}/close`).send(range).expect(401);
      await book(room);
    });

    it('closes the nights for new bookings and counts those already made', async () => {
      const room = await api.roomType(3);
      await book(room);
      const response = await close(room, 'u-staff').expect(200);
      contract.check('closeRoomType', response);
      expect(response.body).toEqual({
        room_type_id: room,
        ...range,
        closed_nights: 2,
        affected_bookings: 1,
      });
      const refused = await http()
        .post('/v1/bookings')
        .set(api.auth('u-guest1'))
        .set('Idempotency-Key', randomUUID())
        .send({ room_type_id: room, check_in: '2027-06-03', nights: 1 })
        .expect(409);
      contract.check('createBooking', refused);
    });

    it('answers 404 and 422 to a wrong room type or dates', async () => {
      contract.check('closeRoomType', await close('rt-missing', 'u-staff').expect(404));
      const room = await api.roomType(1);
      for (const body of [{}, { from: range.to, to: range.from }, { ...range, extra: 1 }]) {
        contract.check('closeRoomType', await close(room, 'u-staff', body).expect(422));
      }
    });
  });

  it('allows the origin of the client alone, without wildcard', async () => {
    const preflight = (origin: string) =>
      http()
        .options('/v1/bookings')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key');
    const allowed = await preflight('http://localhost:8081').expect(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:8081');
    expect(allowed.headers['access-control-allow-headers']).toContain('Authorization');
    const foreign = await preflight('http://localhost:8082');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    // a form of another site carries no token, so it is refused before any action
    const form = await http()
      .post('/v1/bookings')
      .set('Origin', 'http://localhost:8082')
      .set('Content-Type', 'text/plain')
      .send('{"room_type_id":"rt-standard","check_in":"2027-06-01","nights":1}')
      .expect(401);
    expect(form.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('has checked the routes of login and access', () => {
    const uncovered = contract.uncovered();
    for (const operation of ['login', 'logout', 'getMe', 'updateBooking', 'closeRoomType']) {
      expect(uncovered).not.toContain(operation);
    }
  });
});
