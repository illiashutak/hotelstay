import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { type Mode, type Problem, reference, share, type Split } from './integrate.worker';

export interface Computation {
  value: number;
  reference: number;
  error: number;
  relative_error: number;
  workers: number;
  /** Whole time: start of the threads, transfer of the task and results, the computation. */
  wall_s: number;
  /** Until every thread is ready, a serial cost that grows with their number. */
  spawn_s: number;
  /** From the start signal to the last partial result. */
  compute_s: number;
  /** Busy time of each thread: the slowest one decides compute_s. */
  threads_s: number[];
}

const WORKER = join(__dirname, 'integrate.worker.js');

/** Integrates on `workers` threads; the main thread stays free meanwhile. */
export async function integrate(
  problem: Problem,
  workers: number,
  mode: Mode,
  split: Split = 'block',
): Promise<Computation> {
  const started = performance.now();
  // [total sum, mutex]
  const shared = new SharedArrayBuffer(16);
  const threads = Array.from({ length: workers }, (_, index) => {
    const task = { problem, parts: share(problem.n, index, workers, split), mode, shared };
    return new Worker(WORKER, { workerData: { kind: 'integrate', task } });
  });
  try {
    await Promise.all(threads.map((thread) => next(thread)));
    const ready = performance.now();
    const answers = (await Promise.all(
      threads.map((thread) => {
        const answer = next(thread);
        thread.postMessage('go');
        return answer;
      }),
    )) as { sum: number; seconds: number }[];
    const finished = performance.now();
    const value =
      mode === 'local'
        ? answers.reduce((total, part) => total + part.sum, 0)
        : (new Float64Array(shared, 0, 1)[0] as number);
    const exact = reference(problem);
    const error = Math.abs(value - exact);
    return {
      value,
      reference: exact,
      error,
      relative_error: exact === 0 ? error : error / Math.abs(exact),
      workers,
      wall_s: (finished - started) / 1000,
      spawn_s: (ready - started) / 1000,
      compute_s: (finished - ready) / 1000,
      threads_s: answers.map((part) => part.seconds),
    };
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
}

/** The next message of a thread, or its failure. */
function next(thread: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const failed = (cause: unknown) => reject(new Error('a worker thread failed', { cause }));
    thread.once('error', failed).once('exit', failed);
    thread.once('message', (message) => {
      thread.off('error', failed).off('exit', failed);
      resolve(message);
    });
  });
}
