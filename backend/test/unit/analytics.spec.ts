import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { referenceReport } from '../../src/analytics/report-reference';
import { finalizedWindows, parseStayEvent, type StayEvent } from '../../src/analytics/windows';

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

describe('windows of stay events', () => {
  const event = (id: string, time: string, kind = 'check_in', hotel = 'h-a'): StayEvent => ({
    event_id: id,
    hotel_id: hotel,
    kind,
    event_time: `2027-03-01T${time}Z`,
  });

  it('counts each id once, only check-ins, a boundary in the next window', () => {
    const windows = finalizedWindows(
      [
        event('1', '10:00:00'),
        event('1', '10:00:00'),
        event('2', '10:59:59'),
        event('3', '10:30:00', 'check_out'),
        event('4', '11:00:00'),
        event('5', '10:15:00', 'check_in', 'h-b'),
        event('6', '12:15:00'),
      ],
      15,
    );
    expect(windows.map((w) => [w.hotel_id, w.window_start.slice(11, 16), w.check_ins])).toEqual([
      ['h-a', '10:00', 2],
      ['h-b', '10:00', 1],
      // [11:00, 12:00) is final: 12:15 - 15 min reaches its end
      ['h-a', '11:00', 1],
    ]);
  });

  it('keeps back the windows that may still change', () => {
    expect(finalizedWindows([event('1', '10:00:00'), event('2', '11:14:59')], 15)).toEqual([]);
    expect(finalizedWindows([], 15)).toEqual([]);
  });

  it('skips what has no id or no time', () => {
    expect(parseStayEvent('not json')).toBeUndefined();
    expect(parseStayEvent('{"event_id":"1"}')).toBeUndefined();
    expect(parseStayEvent('{"event_time":"2027-03-01T10:00:00Z"}')).toBeUndefined();
  });
});
