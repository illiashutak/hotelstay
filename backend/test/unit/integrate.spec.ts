import { integrate } from '../../src/forecast/integrate';
import { type Problem, share } from '../../src/forecast/integrate.worker';

const problem: Problem = {
  fn: 'rooms',
  a: 0,
  b: 90,
  n: 10_001,
  rooms: 100,
  method: 'midpoint',
  order: 'ascending',
};

describe('parallel integration', () => {
  it.each(['block', 'cyclic'] as const)('deals every part exactly once (%s)', (split) => {
    for (const [n, count] of [
      [10, 4],
      [3, 4],
      [10_001, 2],
    ] as const) {
      const dealt: number[] = [];
      for (let index = 0; index < count; index += 1) {
        const { first, end, step } = share(n, index, count, split);
        for (let i = first; i < end; i += step) dealt.push(i);
      }
      expect(dealt.sort((x, y) => x - y)).toEqual(Array.from({ length: n }, (_, i) => i));
    }
  });

  it('does not depend on the number of threads beyond rounding', async () => {
    const [one, two, four] = await Promise.all(
      [1, 2, 4].map((workers) => integrate(problem, workers, 'local')),
    );
    expect(two?.value).toBeCloseTo(one?.value ?? NaN, 8);
    expect(four?.value).toBeCloseTo(one?.value ?? NaN, 8);
    expect(one?.relative_error).toBeLessThan(1e-8);
  });

  it('gives the same value with both splits and both orders', async () => {
    const reference = await integrate(problem, 1, 'local');
    for (const split of ['block', 'cyclic'] as const) {
      for (const order of ['ascending', 'descending'] as const) {
        const result = await integrate({ ...problem, order }, 4, 'local', split);
        expect(result.value).toBeCloseTo(reference.value, 8);
        expect(result.threads_s).toHaveLength(4);
      }
    }
  });
});
