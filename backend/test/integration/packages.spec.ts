/** Web lab 6, the change: service packages behind a flag, the backfill and the way back. */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { backfillServices } from '../../src/bookings/backfill-services';
import { loadConfig } from '../../src/platform/config';
import { Database } from '../../src/platform/database';
import { startApi, type TestApi } from './api';
import { type Contract, loadContract } from './contract';
import { TEST_DATABASE_URL } from './database-url';

jest.setTimeout(60_000);

interface Created {
  id: string;
  total_minor: number;
  prepayment_minor: number;
  services_minor: number;
  packages: { id: string; amount_minor: number }[];
}

describe('service packages', () => {
  let api: TestApi;
  let contract: Contract;
  let database: Database;
  let room: string;

  beforeAll(async () => {
    api = await startApi();
    contract = loadContract('web.openapi.yaml');
    database = new Database(loadConfig({ ROLE: 'api', DATABASE_URL: TEST_DATABASE_URL }));
    room = await api.roomType(10);
  });

  afterAll(async () => {
    await flag(false);
    await database.onApplicationShutdown();
    await api.close();
  });

  const flag = (enabled: boolean) =>
    api.db.query(`UPDATE feature_flag SET enabled = $1 WHERE name = 'service_packages'`, [enabled]);
  const book = (packageIds?: string[], key: string = randomUUID()) =>
    request(api.server())
      .post('/v1/bookings')
      .set(api.auth('u-guest1'))
      .set('Idempotency-Key', key)
      .send({
        room_type_id: room,
        check_in: '2027-06-01',
        nights: 2,
        ...(packageIds ? { package_ids: packageIds } : {}),
      });
  const offered = async () => {
    const response = await request(api.server())
      .get('/v1/hotels')
      .set(api.auth('u-guest1'))
      .expect(200);
    contract.check('listHotels', response);
    const hotels = (response.body as { items: { id: string; packages: { id: string }[] }[] }).items;
    return hotels.find((hotel) => hotel.id === 'h-kyiv')!.packages.map((each) => each.id);
  };

  it('offers nothing while the flag is off', async () => {
    expect(await offered()).toEqual([]);
    expect((await book(['sp-kyiv-breakfast'])).status).toBe(422);
    const plain = await book();
    expect(plain.body).toMatchObject({ total_minor: 2001, services_minor: 0, packages: [] });
  });

  it('fills the rows of the previous version in batches', async () => {
    // what the previous version writes: no value for the new column
    for (let i = 0; i < 5; i += 1) {
      await api.db.query(
        `INSERT INTO booking (user_id, room_type_id, check_in, nights, guest_name, total_minor,
                              prepayment_minor, currency, status)
         VALUES ('u-guest1', $1, '2027-06-05', 1, 'Гість', 1004, 1004, 'UAH', 'cancelled')`,
        [room],
      );
    }
    const batches: number[] = [];
    expect(await backfillServices(database, 2, (filled) => batches.push(filled))).toBe(5);
    expect(batches).toEqual([2, 2, 1]);
    const left = await api.db.query('SELECT 1 FROM booking WHERE services_minor IS NULL');
    expect(left.rowCount).toBe(0);
  });

  it('adds the price of the chosen packages to the total', async () => {
    await flag(true);
    expect(await offered()).toEqual(['sp-kyiv-breakfast', 'sp-kyiv-transfer']);
    const key = randomUUID();
    const response = await book(['sp-kyiv-transfer', 'sp-kyiv-breakfast'], key);
    contract.check('createBooking', response);
    const created = response.body as Created;
    // nights 1000 + 1001, breakfast 25000 a night, transfer 60000 once
    expect(created).toMatchObject({
      total_minor: 2001 + 110_000,
      services_minor: 110_000,
      prepayment_minor: 1000,
      packages: [
        { id: 'sp-kyiv-breakfast', amount_minor: 50_000 },
        { id: 'sp-kyiv-transfer', amount_minor: 60_000 },
      ],
    });
    // the order of the ids is not a different request
    expect((await book(['sp-kyiv-breakfast', 'sp-kyiv-transfer'], key)).body).toEqual(created);
    expect((await book(['sp-kyiv-breakfast'], key)).status).toBe(422);
  });

  it('refuses a package of another hotel and a repeated one', async () => {
    expect((await book(['sp-lisbon-transfer'])).status).toBe(422);
    expect((await book(['sp-kyiv-transfer', 'sp-kyiv-transfer'])).status).toBe(422);
  });

  it('keeps what was bought when the flag is switched off again', async () => {
    const bought = (await book(['sp-kyiv-transfer'])).body as Created;
    await flag(false);
    const read = await request(api.server())
      .get(`/v1/bookings/${bought.id}`)
      .set(api.auth('u-guest1'))
      .expect(200);
    expect(read.body).toMatchObject({ services_minor: 60_000, total_minor: 62_001 });
  });
});
