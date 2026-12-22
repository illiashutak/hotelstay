/** Lab 6 of DPC: the resource of the room allocator checks the generation of every write. */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from 'pg';
import request from 'supertest';
import { RoomAssignmentHandler } from '../../src/bookings/room-assignment';
import { loadConfig } from '../../src/platform/config';
import { Database } from '../../src/platform/database';
import { JsonLogger } from '../../src/platform/json-logger';
import type { DomainEvent } from '../../src/platform/outbox';
import { startApp } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

const AUTH = { Authorization: 'Bearer dev-token' };

jest.setTimeout(60_000);

describe('room allocation', () => {
  const roomType = `rt-${randomUUID()}`;
  let app: NestExpressApplication;
  let unfenced: NestExpressApplication;
  let contract: Contract;
  let db: Client;
  let first: string;
  let second: string;

  const http = (of = app) => request(of.getHttpServer());
  const call = async (operation: string, test: request.Test) => {
    const response = await test;
    contract.check(operation, {
      status: response.status,
      type: response.type,
      text: response.text,
    });
    return response;
  };
  const register = (owner: string, generation: number) =>
    call(
      'registerGeneration',
      http().post('/v1/allocation/generations').set(AUTH).send({ owner, generation }),
    );
  const assign = (
    owner: string,
    generation: number,
    booking: string,
    room: number,
    of: NestExpressApplication = app,
  ) =>
    call(
      'assignRoom',
      http(of)
        .post('/v1/allocation/assignments')
        .set(AUTH)
        .send({ owner, generation, booking_id: booking, room_no: room }),
    );
  const check = async () =>
    (await call('checkHistory', http().get('/v1/history/check').set(AUTH))).body as {
      ok: boolean;
      double_booked: { booking_ids: string[] }[];
      stale_accepted: { generation: number }[];
    };
  const book = async (userId: string, checkIn: string) => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO booking (user_id, room_type_id, check_in, nights, guest_name, total_minor,
                            prepayment_minor, currency, status)
       VALUES ($1, $2, $3, 2, 'Гість', 2000, 1000, 'UAH', 'confirmed') RETURNING id`,
      [userId, roomType, checkIn],
    );
    return rows[0]!.id;
  };
  const clean = async () => {
    await db.query('DELETE FROM operation_history');
    await db.query('DELETE FROM room_assignment');
    await db.query(`UPDATE role_generation SET owner = NULL, generation = 0, registered_at = NULL`);
  };

  beforeAll(async () => {
    db = new Client({ connectionString: TEST_DATABASE_URL });
    await db.connect();
    await clean();
    await db.query(
      `INSERT INTO room_type (id, hotel_id, name, rooms) VALUES ($1, 'h-kyiv', $1, 2)`,
      [roomType],
    );
    const env = { ROLE: 'compute', API_TOKEN: 'dev-token' };
    app = await startApp(env);
    unfenced = await startApp({ ...env, FENCING: 'off' });
    contract = loadContract('dpc.openapi.yaml');
    first = await book('u-guest1', '2027-06-02');
  });

  afterAll(async () => {
    await clean();
    await db.query('DELETE FROM booking WHERE room_type_id = $1', [roomType]);
    await db.query('DELETE FROM room_type WHERE id = $1', [roomType]);
    await db.end();
    await app.close();
    await unfenced.close();
  });

  it('registers only a newer generation', async () => {
    expect((await register('coordinator-a', 10)).status).toBe(200);
    expect((await register('coordinator-b', 9)).status).toBe(409);
    expect((await register('coordinator-a', 10)).status).toBe(200);
  });

  it('accepts a write of the registered owner once', async () => {
    const snapshot = await call(
      'getAllocationSnapshot',
      http().get('/v1/allocation/snapshot').set(AUTH),
    );
    expect(snapshot.body).toMatchObject({ rooms: { [roomType]: 2 } });
    const answer = await assign('coordinator-a', 10, first, 1);
    expect((answer.body as { assignment_id: string }).assignment_id).toBeTruthy();
    expect((await assign('coordinator-a', 10, first, 1)).body).toEqual({ assignment_id: null });
    const events = await db.query(
      `SELECT 1 FROM outbox WHERE type = 'room.assigned' AND entity_id = $1`,
      [first],
    );
    expect(events.rowCount).toBe(1);
  });

  it('refuses what does not exist', async () => {
    expect((await assign('coordinator-a', 10, randomUUID(), 1)).status).toBe(422);
    expect((await assign('coordinator-a', 10, first, 3)).status).toBe(422);
    expect((await assign('coordinator-a', 10, 'none', 1)).status).toBe(422);
  });

  it('refuses a replaced owner and one that never registered', async () => {
    // an earlier arrival takes room 1 in the plan of the new owner
    second = await book('u-guest2', '2027-06-01');
    expect((await register('coordinator-b', 11)).status).toBe(200);
    expect((await assign('coordinator-b', 11, second, 1)).status).toBe(200);
    expect((await assign('coordinator-b', 11, first, 2)).status).toBe(200);
    // the delayed plan of the old owner
    expect((await assign('coordinator-a', 10, first, 1)).status).toBe(409);
    expect((await assign('coordinator-a', 12, first, 1)).status).toBe(409);
    expect(await check()).toEqual({ ok: true, double_booked: [], stale_accepted: [] });
  });

  it('breaks the invariant without the check of the resource', async () => {
    expect((await assign('coordinator-a', 10, first, 1, unfenced)).status).toBe(200);
    const result = await check();
    expect(result.ok).toBe(false);
    expect(result.double_booked[0]!.booking_ids.sort()).toEqual([first, second].sort());
    expect(result.stale_accepted.map((each) => each.generation)).toEqual([10]);
  });

  it('lets the Web side apply each assignment once and tell the guest', async () => {
    const { rows } = await db.query<DomainEvent>(
      `SELECT id, type, entity_id, data FROM outbox
        WHERE type = 'room.assigned' AND entity_id = $1 ORDER BY seq LIMIT 1`,
      [second],
    );
    const database = new Database(
      loadConfig({ ROLE: 'compute', API_TOKEN: 'x', DATABASE_URL: TEST_DATABASE_URL }),
    );
    const handler = new RoomAssignmentHandler(database, new JsonLogger('test', () => undefined));
    await handler.handle(rows[0]!);
    await handler.handle(rows[0]!);
    await database.onApplicationShutdown();

    const booking = await db.query('SELECT room_no FROM booking WHERE id = $1', [second]);
    expect(booking.rows).toEqual([{ room_no: 1 }]);
    const told = await db.query(
      `SELECT user_id FROM notification WHERE type = 'room.ready' AND data ->> 'booking_id' = $1`,
      [second],
    );
    expect(told.rows).toEqual([{ user_id: 'u-guest2' }]);
    const events = await db.query(
      `SELECT 1 FROM outbox WHERE type = 'room.ready' AND entity_id = $1`,
      [second],
    );
    expect(events.rowCount).toBe(1);
  });

  it('shows the owner of the role and the history, only with the token', async () => {
    const owner = await call('getCoordinator', http().get('/v1/coordinator').set(AUTH));
    expect(owner.status).toBe(200);
    const history = await call('getHistory', http().get('/v1/history').set(AUTH));
    expect(history.body).toMatchObject({
      registered: { owner: 'coordinator-b', generation: 11 },
    });
    expect((await call('getHistory', http().get('/v1/history'))).status).toBe(401);
  });
});
