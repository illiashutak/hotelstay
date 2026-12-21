import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JsonLogger } from '../platform/json-logger';
import type { ComputeRequest } from './compute-input';
import { type Computation, integrate } from './integrate';

export interface ComputeJob {
  id: string;
  state: 'running' | 'done' | 'failed';
  /** Threads still computing. */
  active_parts: number;
  result:
    | (Computation & { n: number; method: string; order: string; mode: string; split: string })
    | null;
}

const KEPT_JOBS = 100;

/**
 * Calculations run one after another, so that one does not take the cores of another. Their
 * states live in the memory of the process.
 */
@Injectable()
export class ForecastService {
  private readonly jobs = new Map<string, ComputeJob>();
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly logger: JsonLogger) {}

  start(request: ComputeRequest): ComputeJob {
    const job: ComputeJob = {
      id: randomUUID(),
      state: 'running',
      active_parts: request.workers,
      result: null,
    };
    this.jobs.set(job.id, job);
    this.forget();
    this.last = this.last.then(() => this.run(job, request));
    return job;
  }

  get(id: string): ComputeJob | undefined {
    return this.jobs.get(id);
  }

  private async run(job: ComputeJob, request: ComputeRequest): Promise<void> {
    const { problem, workers, mode, split } = request;
    try {
      const computation = await integrate(problem, workers, mode, split);
      job.result = {
        ...computation,
        n: problem.n,
        method: problem.method,
        order: problem.order,
        mode,
        split,
      };
      job.state = 'done';
    } catch (error) {
      job.state = 'failed';
      this.logger.error('calculation failed', error instanceof Error ? error.stack : error, job.id);
    }
    job.active_parts = 0;
  }

  /** Drops the oldest finished jobs over the limit. */
  private forget(): void {
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= KEPT_JOBS) {
        return;
      }
      if (job.state !== 'running') {
        this.jobs.delete(id);
      }
    }
  }
}
