import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { referenceReport } from '../../src/analytics/report-reference';

describe('report without Spark', () => {
  let folder: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'report-'));
  });
  afterAll(() => rm(folder, { recursive: true }));

  it('spreads a booking over its nights and divides the totals', async () => {
    const hotels = join(folder, 'hotels.csv');
    const history = join(folder, 'history.csv');
    await writeFile(hotels, 'hotel_id,name,city,currency,rooms\nh-a,A,X,UAH,2\n');
    await writeFile(
      history,
      [
        'booking_id,hotel_id,room_type_id,check_in,nights,price_minor',
        // one night in January, two in February
        'b-1,h-a,rt,2027-01-31,3,100',
        'b-2,h-a,rt,2027-02-01,1,200',
        // a hotel without a row in the reference table drops out, as in the join
        'b-3,h-z,rt,2027-02-01,1,999',
        '',
      ].join('\n'),
    );

    expect(await referenceReport(history, hotels)).toEqual([
      {
        ...{ hotel_id: 'h-a', name: 'A', currency: 'UAH', rooms: 2, month: '2027-01' },
        ...{ room_nights: 1, revenue_minor: '100', capacity_nights: 62 },
        ...{ avg_price_minor: 100, occupancy: 1 / 62 },
      },
      {
        ...{ hotel_id: 'h-a', name: 'A', currency: 'UAH', rooms: 2, month: '2027-02' },
        ...{ room_nights: 3, revenue_minor: '400', capacity_nights: 56 },
        // from the totals, not from the averages of the bookings
        ...{ avg_price_minor: 400 / 3, occupancy: 3 / 56 },
      },
    ]);
  });
});
