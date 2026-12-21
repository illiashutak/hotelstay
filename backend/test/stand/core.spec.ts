/** Checks of the running Compose stand (core profile). Started by `make verify`. */
import { Client } from 'pg';

const NGINX = process.env['NGINX_URL'] ?? 'http://localhost:8080';
const INSTANCES = {
  'app-a': process.env['APP_A_URL'] ?? 'http://localhost:8001',
  'app-b': process.env['APP_B_URL'] ?? 'http://localhost:8002',
  compute: process.env['COMPUTE_URL'] ?? 'http://localhost:8000',
};
const DATABASE_URL = process.env['DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app';

interface Health {
  status: string;
  instance: string;
}

async function health(base: string): Promise<{ response: Response; body: Health }> {
  const response = await fetch(`${base}/health`);
  return { response, body: (await response.json()) as Health };
}

describe('core stand', () => {
  it.each(Object.entries(INSTANCES))('%s is alive under its own name', async (name, base) => {
    const { response, body } = await health(base);
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'ok', instance: name });
    expect(response.headers.get('x-request-id')).toBeTruthy();
  });

  it('nginx balances requests over both api instances', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 10; i += 1) {
      const { response, body } = await health(NGINX);
      expect(response.headers.get('x-request-id')).toBeTruthy();
      seen.add(body.instance);
    }
    expect([...seen].sort()).toEqual(['app-a', 'app-b']);
  });

  it('nginx passes Problem Details through', async () => {
    const response = await fetch(`${NGINX}/v1/nope`);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
  });

  it('the migration runner has prepared the database', async () => {
    const client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const result = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('schema_migrations') IS NOT NULL AS exists",
      );
      expect(result.rows[0]?.exists).toBe(true);
    } finally {
      await client.end();
    }
  });
});

describe('booking through nginx', () => {
  const headers = { 'X-User-Id': 'u-guest1', 'Content-Type': 'application/json' };

  it('books, reads and cancels on the stand with its demo data', async () => {
    const created = await fetch(`${NGINX}/v1/bookings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room_type_id: 'rt-standard', check_in: '2027-06-01', nights: 2 }),
    });
    expect(created.status).toBe(201);
    const url = `${NGINX}${created.headers.get('location')}`;

    const read = await fetch(url, { headers });
    expect(await read.json()).toMatchObject({ status: 'held' });

    const cancelled = await fetch(`${url}/cancel`, { method: 'POST', headers });
    expect(await cancelled.json()).toMatchObject({ status: 'cancelled' });
  });
});
