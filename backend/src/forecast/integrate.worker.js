'use strict';
/**
 * Numerical integration of lab 2 and the thread that does one share of it. Plain CommonJS, so
 * that `new Worker(...)` can load the same file under Jest and in the built image.
 */
const { isMainThread, parentPort, workerData } = require('node:worker_threads');

/** @typedef {'rooms' | 'exp'} FunctionName */
/** @typedef {'midpoint' | 'trapezoid' | 'simpson'} Method */
/** @typedef {'ascending' | 'descending'} Order */
/** @typedef {'none' | 'lock' | 'local'} Mode */
/** @typedef {'block' | 'cyclic'} Split how the parts are dealt to the threads */
/**
 * @typedef {object} Problem
 * @property {FunctionName} fn
 * @property {number} a
 * @property {number} b
 * @property {number} n parts of the interval
 * @property {number} rooms N of the card function
 * @property {Method} method
 * @property {Order} order
 */

const YEAR = 365;
const phase = (/** @type {number} */ day) => (2 * Math.PI * (day - 196)) / YEAR;

/** Each function with its antiderivative: the reference is F(b) - F(a). */
const FUNCTIONS = {
  // card C07: occupied rooms on day d of a hotel with N rooms; the integral is room-nights
  rooms: {
    f: (/** @type {number} */ d, /** @type {number} */ N) => N * (0.6 + 0.3 * Math.cos(phase(d))),
    F: (/** @type {number} */ d, /** @type {number} */ N) =>
      N * (0.6 * d + (54.75 / Math.PI) * Math.sin(phase(d))),
  },
  // test function of the convergence study: the card function is periodic over a year, so the
  // rules integrate it over [0, 365] exactly and cannot show their order
  exp: { f: Math.exp, F: Math.exp },
};

/**
 * The parts of thread `index` out of `count`: every `step`-th from `first` to below `end`, with
 * no gaps and no overlap between threads. `block` gives each thread a stretch of the interval,
 * `cyclic` deals the parts in turn, so every thread sees the whole interval.
 * @returns {{ first: number, end: number, step: number }}
 */
function share(
  /** @type {number} */ n,
  /** @type {number} */ index,
  /** @type {number} */ count,
  /** @type {Split} */ split = 'block',
) {
  if (split === 'cyclic') {
    return { first: index, end: n, step: count };
  }
  return {
    first: Math.floor((n * index) / count),
    end: Math.floor((n * (index + 1)) / count),
    step: 1,
  };
}

/** The area of part i by the chosen rule. */
function partOf(/** @type {Problem} */ { fn, a, b, n, rooms, method }) {
  const h = (b - a) / n;
  const { f } = FUNCTIONS[fn];
  const at = (/** @type {number} */ x) => f(x, rooms);
  if (method === 'midpoint') {
    return (/** @type {number} */ i) => at(a + (i + 0.5) * h) * h;
  }
  if (method === 'trapezoid') {
    return (/** @type {number} */ i) => ((at(a + i * h) + at(a + (i + 1) * h)) * h) / 2;
  }
  return (/** @type {number} */ i) =>
    ((at(a + i * h) + 4 * at(a + (i + 0.5) * h) + at(a + (i + 1) * h)) * h) / 6;
}

/** The parts of a share, handed to `add` one by one. */
function forParts(
  /** @type {Problem} */ problem,
  /** @type {ReturnType<typeof share>} */ { first, end, step },
  /** @type {(term: number) => void} */ add,
) {
  const part = partOf(problem);
  if (problem.order === 'ascending') {
    for (let i = first; i < end; i += step) add(part(i));
  } else {
    const last = first + Math.floor((end - first - 1) / step) * step;
    for (let i = last; i >= first; i -= step) add(part(i));
  }
}

function reference(/** @type {Problem} */ { fn, a, b, rooms }) {
  const { F } = FUNCTIONS[fn];
  return F(b, rooms) - F(a, rooms);
}

/**
 * The share of one thread. `local` returns its own sum; `none` and `lock` add every part to one
 * number in shared memory, without and with a mutex.
 * @param {{
 *   problem: Problem,
 *   parts: ReturnType<typeof share>,
 *   mode: Mode,
 *   shared: SharedArrayBuffer,
 * }} task
 */
function sumShare({ problem, parts, mode, shared }) {
  if (mode === 'local') {
    let sum = 0;
    forParts(problem, parts, (term) => {
      sum += term;
    });
    return sum;
  }
  const total = new Float64Array(shared, 0, 1);
  if (mode === 'none') {
    // read, add, write: another thread may write in between, and its part is lost
    forParts(problem, parts, (term) => {
      total[0] = /** @type {number} */ (total[0]) + term;
    });
    return 0;
  }
  const lock = new Int32Array(shared, 8, 1);
  forParts(problem, parts, (term) => {
    while (Atomics.compareExchange(lock, 0, 0, 1) !== 0) {
      Atomics.wait(lock, 0, 1);
    }
    total[0] = /** @type {number} */ (total[0]) + term;
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  });
  return 0;
}

if (!isMainThread && parentPort && workerData?.kind === 'integrate') {
  const port = parentPort;
  // start all threads together, after every one of them is up
  port.once('message', () => {
    const started = performance.now();
    const sum = sumShare(workerData.task);
    port.postMessage({ sum, seconds: (performance.now() - started) / 1000 });
  });
  port.postMessage('ready');
}

module.exports = { FUNCTIONS, share, reference };
