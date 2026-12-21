import { Controller, Get, Inject } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config';

@Controller()
export class HealthController {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Liveness only: must answer without touching the database. */
  @Get('health')
  health(): { status: 'ok'; instance: string } {
    return { status: 'ok', instance: this.config.instance };
  }
}
