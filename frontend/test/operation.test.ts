import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, createApi, type OperationState } from '../lib/api.ts';
import { followOperation } from '../lib/operation.ts';

const state = (status: OperationState['operation']['status'], retryAfter?: number) => ({
  operation: { id: 'op-1', status, result: null },
  ...(retryAfter === undefined ? {} : { retryAfter }),
});

const unavailable = () =>
  new ApiError({ status: 503, title: 'busy', detail: undefined, requestId: null, retryAfter: 7 });

describe('following a long operation', () => {
  it('waits as long as Retry-After asks and stops at the end', async () => {
    const pauses: number[] = [];
    const answers = [state('running', 3), state('succeeded')];
    const seen: string[] = [];
    const last = await followOperation(state('pending', 2), {
      read: () => Promise.resolve(answers.shift()!),
      onState: (each) => seen.push(each.operation.status),
      sleep: (ms) => Promise.resolve(void pauses.push(ms)),
    });
    assert.deepEqual(pauses, [2000, 3000]);
    assert.deepEqual(seen, ['pending', 'running', 'succeeded']);
    assert.equal(last.operation.status, 'succeeded');
  });

  it('goes on after a temporary failure and fails on a final one', async () => {
    const pauses: number[] = [];
    let looks = 0;
    const read = () => {
      looks += 1;
      return looks === 1 ? Promise.reject(unavailable()) : Promise.resolve(state('failed'));
    };
    const options = {
      onState: () => {},
      sleep: (ms: number) => Promise.resolve(void pauses.push(ms)),
    };
    const last = await followOperation(state('pending', 2), { read, ...options });
    assert.deepEqual(pauses, [2000, 7000]);
    assert.equal(last.operation.status, 'failed');

    const notFound = new ApiError({
      status: 404,
      title: 'no',
      detail: undefined,
      requestId: null,
    });
    await assert.rejects(
      followOperation(state('pending'), { read: () => Promise.reject(notFound), ...options }),
      notFound,
    );
  });

  it('gives up after the allowed number of looks', async () => {
    let looks = 0;
    const last = await followOperation(state('pending'), {
      read: () => Promise.resolve((looks++, state('running'))),
      onState: () => {},
      sleep: () => Promise.resolve(),
      attempts: 4,
    });
    assert.equal(looks, 4);
    assert.equal(last.operation.status, 'running');
  });

  it('reads Retry-After of an accepted operation', async () => {
    const api = createApi('http://web', 'token', (url, init) => {
      assert.equal(url, 'http://web/v1/bookings/b-1/prepayments');
      assert.equal((init?.headers as Record<string, string>)['Idempotency-Key'], 'key-12345');
      return Promise.resolve(
        new Response(JSON.stringify(state('pending').operation), {
          status: 202,
          headers: { 'Retry-After': '2' },
        }),
      );
    });
    assert.deepEqual(await api.prepay('b-1', 'key-12345'), state('pending', 2));
  });
});
