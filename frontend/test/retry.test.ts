import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApi, type Fetch, ResultUnknownError } from '../lib/api.ts';
import { backoffMs, DEFAULT_POLICY, type RetryPolicy } from '../lib/retry.ts';

/** A clock that moves only when the client sleeps. */
function policy(changes: Partial<RetryPolicy> = {}) {
  const pauses: number[] = [];
  let time = 0;
  return {
    pauses,
    value: {
      ...DEFAULT_POLICY,
      random: () => 1,
      now: () => time,
      sleep: (ms: number) => {
        pauses.push(ms);
        time += ms;
        return Promise.resolve();
      },
      ...changes,
    } satisfies RetryPolicy,
  };
}

/** Answers in turn with the given statuses; 0 stands for a connection without an answer. */
function server(...statuses: (number | [number, number])[]) {
  const keys: string[] = [];
  const send: Fetch = (_url, init) => {
    keys.push((init?.headers as Record<string, string>)['Idempotency-Key'] ?? '');
    const next = statuses[Math.min(keys.length, statuses.length) - 1] ?? 0;
    const [status, retryAfter] = Array.isArray(next) ? next : [next, undefined];
    if (status === 0) {
      return Promise.reject(new TypeError('connection reset'));
    }
    return Promise.resolve(
      new Response(JSON.stringify({ id: 'b1', title: 'x', status }), {
        status,
        headers: retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) },
      }),
    );
  };
  return { send, keys };
}

const stay = { room_type_id: 'rt-suite', check_in: '2027-06-01', nights: 1 };

describe('repeats of a booking', () => {
  it('uses one key in all attempts and doubles the pause', async () => {
    const api = server(0, 503, 502, 201);
    const clock = policy();
    const booking = await createApi('http://api', 'u', api.send, clock.value).book(stay, 'key-1');
    assert.equal(booking.id, 'b1');
    assert.deepEqual(api.keys, ['key-1', 'key-1', 'key-1', 'key-1']);
    assert.deepEqual(clock.pauses, [500, 1000, 2000]);
  });

  it('scatters the pause and caps it', () => {
    const half = { ...DEFAULT_POLICY, random: () => 0.5 };
    assert.equal(backoffMs(2, 0, half), 250);
    assert.equal(backoffMs(4, 0, half), 1000);
    assert.equal(backoffMs(20, 0, half), DEFAULT_POLICY.maxDelayMs / 2);
  });

  it('waits not less than Retry-After, also while the first attempt is processed', async () => {
    const api = server([429, 3], [409, 1], 201);
    const clock = policy({ random: () => 0 });
    await createApi('http://api', 'u', api.send, clock.value).book(stay, 'key-1');
    assert.deepEqual(clock.pauses, [3000, 1000]);
  });

  it('does not repeat a final refusal', async () => {
    for (const status of [400, 404, 409, 422]) {
      const api = server(status);
      const clock = policy();
      await assert.rejects(
        createApi('http://api', 'u', api.send, clock.value).book(stay, 'key-1'),
        (error) => error instanceof ApiError && !(error instanceof ResultUnknownError),
      );
      assert.equal(api.keys.length, 1);
    }
  });

  it('says the result is unknown after the last attempt', async () => {
    const api = server(0);
    const clock = policy();
    await assert.rejects(
      createApi('http://api', 'u', api.send, clock.value).book(stay, 'key-1'),
      (error) =>
        error instanceof ResultUnknownError && error.problem.title === 'Результат невідомий',
    );
    assert.equal(api.keys.length, DEFAULT_POLICY.attempts);
  });

  it('stops when the whole wait would be too long', async () => {
    const api = server([503, 20]);
    const clock = policy();
    await assert.rejects(
      createApi('http://api', 'u', api.send, clock.value).book(stay, 'key-1'),
      ResultUnknownError,
    );
    // one pause of 20 s fits into 30 s, the next one does not
    assert.equal(api.keys.length, 2);
  });
});
