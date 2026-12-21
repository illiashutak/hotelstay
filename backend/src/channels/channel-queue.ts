/**
 * Accepts requests into the bounded queue and hands them on: to exactly WORKERS workers of this
 * process (EXECUTION=local), or as tasks to the executor nodes, not more than IN_FLIGHT_LIMIT
 * unfinished at once (EXECUTION=tasks).
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { Metrics, type Sample } from '../platform/metrics';
import { problem } from '../platform/problem';
import { BoundedQueue } from './bounded-queue';
import type { ChannelBookingInput } from './channel-input';
import { ChannelStore, monotonicNs, Rejection } from './channel-store';
import { TaskProducer } from './task-producer';

interface Job extends ChannelBookingInput {
  receivedNs: bigint;
}

@Injectable()
export class ChannelQueue implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly queue: BoundedQueue<Job>;
  private readonly completion: Sample;
  private workers: Promise<void>[] = [];
  private busy = 0;
  private rejected = 0;
  /** Tasks handed over whose effect is not recorded yet. */
  private readonly unfinished = new Set<string>();
  private submittedTasks = 0;
  private freed: (() => void) | undefined;
  private closing = false;

  constructor(
    private readonly store: ChannelStore,
    private readonly logger: JsonLogger,
    private readonly tasks: TaskProducer,
    metrics: Metrics,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.queue = new BoundedQueue(config.queueCapacity);
    this.completion = metrics.sample('completion_ms');
    metrics.gauge('queue_length', () => this.queue.length);
    metrics.gauge('in_flight', () => this.busy + this.unfinished.size);
    metrics.gauge('tasks_submitted', () => this.submittedTasks);
    metrics.gauge('rejected', () => this.rejected);
  }

  async onApplicationBootstrap(): Promise<void> {
    const tasks = this.config.execution === 'tasks';
    const interrupted = await this.store.failInterrupted(
      tasks ? ['queued'] : ['queued', 'processing'],
    );
    if (interrupted > 0) {
      this.logger.warn(`failed ${interrupted} requests interrupted by a restart`);
    }
    if (!tasks) {
      this.workers = Array.from({ length: this.config.workers }, () => this.work());
      return;
    }
    await this.tasks.connect();
    for (const id of await this.store.unfinishedTasks()) {
      this.unfinished.add(id);
    }
    this.workers = [this.dispatch()];
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    this.queue.close();
    this.freed?.();
    await Promise.all(this.workers);
  }

  /** The effect of a task is recorded: its place is free. */
  finished(requestId: string, completionMs?: number): void {
    if (completionMs !== undefined) {
      this.completion.add(completionMs);
    }
    if (this.unfinished.delete(requestId)) {
      this.freed?.();
      this.freed = undefined;
    }
  }

  /**
   * Stores and queues a request, or answers 429 at once when there is no place for it.
   * Returns the mark of its arrival.
   */
  async accept(input: ChannelBookingInput): Promise<bigint> {
    const receivedNs = monotonicNs();
    const place = this.queue.tryReserve();
    if (!place) {
      this.rejected += 1;
      throw problem(429, 'the queue is full', { 'Retry-After': '1' });
    }
    let stored = false;
    try {
      stored = await this.store.insert(input, receivedNs);
    } finally {
      if (!stored) {
        place.cancel();
      }
    }
    if (!stored) {
      throw problem(409, 'a request with this request_id was already accepted');
    }
    place.put({ ...input, receivedNs });
    return receivedNs;
  }

  /** Takes a request only when a task may be submitted, so the rest wait in the queue. */
  private async dispatch(): Promise<void> {
    while (!this.closing) {
      if (this.unfinished.size >= this.config.inFlightLimit) {
        await new Promise<void>((resolve) => (this.freed = resolve));
        continue;
      }
      const job = await this.queue.take();
      if (!job) {
        return;
      }
      this.unfinished.add(job.requestId);
      const startedNs = monotonicNs();
      if (!(await this.submit(job.requestId))) {
        return; // shutting down: the request stays queued and is failed on the next start
      }
      this.submittedTasks += 1;
      try {
        await this.store.submitted(job.requestId, startedNs);
      } catch (error) {
        this.logger.error(`cannot mark request ${job.requestId}: ${String(error)}`);
      }
    }
  }

  private async submit(requestId: string): Promise<boolean> {
    while (!this.closing) {
      try {
        await this.tasks.send(requestId);
        return true;
      } catch (error) {
        this.logger.error(`cannot submit task ${requestId}: ${String(error)}`);
        await sleep(1000);
      }
    }
    return false;
  }

  private async work(): Promise<void> {
    for (let job = await this.queue.take(); job; job = await this.queue.take()) {
      this.busy += 1;
      const finished = await this.process(job);
      this.completion.add(Number(finished - job.receivedNs) / 1e6);
      this.busy -= 1;
    }
  }

  /** Brings one request to a final state; never throws. */
  private async process(job: Job): Promise<bigint> {
    try {
      await this.store.start(job.requestId);
      await this.confirmInChannel();
      return await this.store.confirm(job);
    } catch (error) {
      if (error instanceof Rejection) {
        return this.end(job.requestId, 'rejected', error.reason);
      }
      this.logger.error(String(error), error instanceof Error ? error.stack : undefined, 'worker');
      return this.end(job.requestId, 'failed', 'processing_error');
    }
  }

  /** While the database is away the request must not be forgotten half done. */
  private async end(id: string, state: 'rejected' | 'failed', reason: string): Promise<bigint> {
    for (;;) {
      try {
        return await this.store.end(id, state, reason);
      } catch (error) {
        this.logger.error(`cannot end request ${id}: ${String(error)}`);
        await sleep(1000);
      }
    }
  }

  /** The slow call of the card: confirmation in the sales channel, outside the critical section. */
  private async confirmInChannel(): Promise<void> {
    const { slowCallMinMs: min, slowCallMaxMs: max } = this.config;
    await sleep(min + Math.random() * (max - min));
  }
}
