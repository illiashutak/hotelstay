/**
 * Readiness and the stop of a process (Web lab 6). After SIGTERM /ready answers 503 and requests
 * are still served for SHUTDOWN_DRAIN_MS with `Connection: close`; then Nest closes the listening
 * socket, which is what stops new work, and started requests get SHUTDOWN_TIMEOUT_MS to finish.
 */
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config';
import { JsonLogger } from './json-logger';

/** How long one check of a dependency may take. */
const CHECK_MS = 2000;

@Injectable()
export class Readiness implements BeforeApplicationShutdown {
  draining = false;
  /** Set by configureApp: cut what is still open when the time for started requests is over. */
  server: Server | undefined;
  private readonly checks: (() => Promise<unknown>)[] = [];
  private drained: Promise<void> | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  /** A dependency without which the process cannot take requests. */
  require(check: () => Promise<unknown>): void {
    this.checks.push(check);
  }

  async ready(): Promise<boolean> {
    if (this.draining) {
      return false;
    }
    const limit = new AbortController();
    try {
      await Promise.race([
        Promise.all(this.checks.map((check) => check())),
        sleep(CHECK_MS, undefined, { signal: limit.signal }).then(() => {
          throw new Error('timeout');
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      limit.abort();
    }
  }

  /** Stops reporting readiness; resolves when the time of the drain is over. Called once or more. */
  drain(): Promise<void> {
    if (!this.drained) {
      this.draining = true;
      this.logger.info('shutdown.draining', { drain_ms: this.config.shutdownDrainMs });
      this.drained = sleep(this.config.shutdownDrainMs);
    }
    return this.drained;
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.drain();
    this.logger.info('shutdown.closing');
    setTimeout(() => this.server?.closeAllConnections(), this.config.shutdownTimeoutMs).unref();
  }
}
