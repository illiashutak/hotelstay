import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApi, type Fetch } from '../lib/api.ts';
import { addDays, money } from '../lib/format.ts';

interface Sent {
  url: string;
  init: RequestInit | undefined;
}

function server(...answers: (() => Response)[]): { send: Fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    send: (url, init) => {
      sent.push({ url, init });
      const answer = answers[sent.length - 1];
      return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError('no connection'));
    },
  };
}

const json =
  (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { status, headers });

const booking = (id: string) => ({ id, status: 'held', total_minor: 100, currency: 'UAH' });

describe('client of the Web API', () => {
  it('reads every page of the list, ignoring fields it does not know', async () => {
    const { send, sent } = server(
      json({ items: [{ ...booking('a'), loyalty: { level: 2 } }], next_cursor: 'c1', total: 2 }),
      json({ items: [booking('b')], next_cursor: null, added_later: true }),
    );
    const items = await createApi('http://api', 'u-guest1', send).bookings(1);
    assert.deepEqual(
      items.map((item) => item.id),
      ['a', 'b'],
    );
    assert.equal(sent[1]?.url, 'http://api/v1/bookings?limit=1&cursor=c1');
  });

  it('sends the token and the booking as JSON', async () => {
    const { send, sent } = server(json(booking('a'), 201));
    await createApi('http://api', 'u-guest2', send).book(
      { room_type_id: 'rt-suite', check_in: '2027-06-01', nights: 2 },
      'key-12345678',
    );
    assert.deepEqual(sent[0]?.init?.headers, {
      Authorization: 'Bearer u-guest2',
      'Idempotency-Key': 'key-12345678',
      'Content-Type': 'application/json',
    });
    assert.equal(sent[0]?.init?.method, 'POST');
  });

  it('turns Problem Details into an error with the request id', async () => {
    const { send } = server(
      json({ title: 'Conflict', status: 409, detail: 'no free room', extra: 1 }, 409, {
        'X-Request-ID': 'req-1',
      }),
    );
    await assert.rejects(createApi('http://api', 'u', send).cancel('a'), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.deepEqual(error.problem, {
        status: 409,
        title: 'Conflict',
        detail: 'no free room',
        requestId: 'req-1',
      });
      return true;
    });
  });

  it('survives an error that is not JSON and a lost connection', async () => {
    const html = server(() => new Response('<html>', { status: 502, statusText: 'Bad Gateway' }));
    await assert.rejects(createApi('http://api', 'u', html.send).hotels(), /Bad Gateway/);
    const lost = server();
    await assert.rejects(createApi('http://api', 'u', lost.send).hotels(), /стенд/);
  });
});

describe('formatting', () => {
  it('writes minor units without floating point', () => {
    assert.equal(money(180005, 'UAH'), `${1800n.toLocaleString('uk-UA')},05 UAH`);
  });

  it('adds days across months and leap years', () => {
    assert.equal(addDays('2028-02-28', 2), '2028-03-01');
  });

  it('logs in without a token and accepts the empty answer of logout', async () => {
    const { send, sent } = server(
      json({ access_token: 't', expires_at: '2027-01-01T00:00:00Z' }),
      () => new Response(null, { status: 204 }),
    );
    const session = await createApi('http://api', undefined, send).login('guest1', 'secret');
    assert.deepEqual(sent[0]?.init?.headers, { 'Content-Type': 'application/json' });
    await createApi('http://api', session.access_token, send).logout();
    assert.deepEqual(sent[1]?.init?.headers, { Authorization: 'Bearer t' });
  });
});
