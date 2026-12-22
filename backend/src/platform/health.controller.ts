import { Controller, Get, Inject } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config';
import { problem } from './problem';
import { Readiness } from './readiness';

@Controller()
export class HealthController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly readiness: Readiness,
  ) {}

  /** Liveness only: must answer without touching the database. */
  @Get('health')
  health(): { status: 'ok'; instance: string } {
    return { status: 'ok', instance: this.config.instance };
  }

  /** Readiness: the database answers and the process is not stopping. */
  @Get('ready')
  async ready(): Promise<{ status: 'ready'; instance: string }> {
    if (!(await this.readiness.ready())) {
      throw problem(503, 'the instance does not take requests', { 'Retry-After': '1' });
    }
    return { status: 'ready', instance: this.config.instance };
  }
}
