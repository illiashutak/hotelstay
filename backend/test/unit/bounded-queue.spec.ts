import { BoundedQueue } from '../../src/channels/bounded-queue';
import { Sample } from '../../src/platform/metrics';

describe('BoundedQueue', () => {
  const put = (queue: BoundedQueue<number>, item: number) => queue.tryReserve()?.put(item);

  it('hands items out in the order they came', async () => {
    const queue = new BoundedQueue<number>(3);
    [1, 2, 3].forEach((item) => put(queue, item));
    expect([await queue.take(), await queue.take(), await queue.take()]).toEqual([1, 2, 3]);
  });

  it('counts claimed places, so it never holds more than its capacity', () => {
    const queue = new BoundedQueue<number>(2);
    const first = queue.tryReserve();
    put(queue, 2);
    expect(queue.tryReserve()).toBeUndefined();
    first?.cancel();
    expect(queue.tryReserve()).toBeDefined();
    expect(queue.length).toBe(1);
    expect(() => first?.put(1)).toThrow('already used');
  });

  it('wakes a sleeping worker when an item arrives, and all of them when closed', async () => {
    const queue = new BoundedQueue<number>(1);
    const [first, second] = [queue.take(), queue.take()];
    put(queue, 7);
    expect(await first).toBe(7);
    queue.close();
    expect(await second).toBeUndefined();
    expect(await queue.take()).toBeUndefined();
  });
});

describe('percentiles', () => {
  it('uses the nearest rank over the last values', () => {
    const sample = new Sample();
    expect(sample.percentiles()).toEqual({ p50: null, p95: null, p99: null });
    for (let value = 100; value >= 1; value -= 1) {
      sample.add(value);
    }
    expect(sample.percentiles()).toEqual({ p50: 50, p95: 95, p99: 99 });
  });
});
