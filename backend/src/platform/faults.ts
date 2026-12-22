import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config';
import { JsonLogger } from './json-logger';

export type FaultPlace =
  | 'after_commit_before_response'
  | 'after_effect_before_ack'
  | 'publisher_before_send'
  | 'after_external_before_commit';

/**
 * Controlled failures of the course: with FAULTS=on and the file /faults/<place> present the
 * process takes the file and dies at once, without graceful shutdown. Removing the file is one
 * atomic action, so one flag stops one process.
 */
@Injectable()
export class Faults {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  /** Stops here while the file exists: makes a pause between a check and a write repeatable. */
  async hold(place: string, signal: AbortSignal): Promise<void> {
    const flag = join(this.config.faultDir, place);
    if (!this.config.faults || !existsSync(flag)) {
      return;
    }
    this.logger.info('fault.hold', { place });
    while (existsSync(flag) && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.logger.info('fault.released', { place });
  }

  hit(place: FaultPlace): void {
    if (!this.config.faults) {
      return;
    }
    try {
      unlinkSync(join(this.config.faultDir, place));
    } catch {
      return; // not armed, or another process took it first
    }
    this.logger.info('fault.hit', { place });
    process.exit(1);
  }
}
