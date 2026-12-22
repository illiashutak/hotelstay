/**
 * The report of lab 4 computed without Spark, from the same CSV files (O4.3). Sums of minor
 * units are exact (bigint); the average price and the occupancy are computed from the totals.
 * Plain TypeScript without decorators: the experiments import this file directly.
 */
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export interface ReportRow {
  hotel_id: string;
  name: string;
  currency: string;
  rooms: number;
  month: string;
  room_nights: number;
  revenue_minor: string;
  capacity_nights: number;
  avg_price_minor: number;
  occupancy: number;
}

interface Hotel {
  name: string;
  currency: string;
  rooms: number;
}

const DAY_MS = 86_400_000;

/** The files of the generator have no quoted fields. */
function columns(header: string, names: string[]): number[] {
  const found = header.split(',');
  return names.map((name) => {
    const index = found.indexOf(name);
    if (index < 0) {
      throw new Error(`column ${name} is missing`);
    }
    return index;
  });
}

async function readHotels(path: string): Promise<Map<string, Hotel>> {
  const [header = '', ...lines] = (await readFile(path, 'utf8')).trim().split('\n');
  const [id, name, currency, rooms] = columns(header, ['hotel_id', 'name', 'currency', 'rooms']);
  return new Map(
    lines.map((line) => {
      const fields = line.split(',');
      return [
        fields[id!]!,
        { name: fields[name!]!, currency: fields[currency!]!, rooms: Number(fields[rooms!]) },
      ];
    }),
  );
}

export async function referenceReport(history: string, hotels: string): Promise<ReportRow[]> {
  const byId = await readHotels(hotels);
  const totals = new Map<string, { nights: number; revenue: bigint }>();
  const lines = createInterface({ input: createReadStream(history), crlfDelay: Infinity });
  let index: number[] | undefined;
  for await (const line of lines) {
    if (!index) {
      index = columns(line, ['hotel_id', 'check_in', 'nights', 'price_minor']);
      continue;
    }
    const fields = line.split(',');
    const [hotelId, checkIn, nights, price] = index.map((i) => fields[i]!);
    if (!byId.has(hotelId!)) {
      continue;
    }
    const first = Date.parse(`${checkIn}T00:00:00Z`);
    for (let night = 0; night < Number(nights); night += 1) {
      const month = new Date(first + night * DAY_MS).toISOString().slice(0, 7);
      const key = `${hotelId} ${month}`;
      let total = totals.get(key);
      if (!total) {
        total = { nights: 0, revenue: 0n };
        totals.set(key, total);
      }
      total.nights += 1;
      total.revenue += BigInt(price!);
    }
  }
  return [...totals.keys()].sort().map((key) => {
    const [hotelId, month] = key.split(' ') as [string, string];
    const { nights, revenue } = totals.get(key)!;
    const hotel = byId.get(hotelId)!;
    const [year, number] = month.split('-').map(Number) as [number, number];
    const capacity = hotel.rooms * new Date(Date.UTC(year, number, 0)).getUTCDate();
    return {
      hotel_id: hotelId,
      name: hotel.name,
      currency: hotel.currency,
      rooms: hotel.rooms,
      month,
      room_nights: nights,
      revenue_minor: revenue.toString(),
      capacity_nights: capacity,
      avg_price_minor: Number(revenue) / nights,
      occupancy: nights / capacity,
    };
  });
}
