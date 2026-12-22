import { type DynamicModule, Module } from '@nestjs/common';
import { Faults } from './faults';
import { APP_CONFIG, type AppConfig } from './config';
import { HealthController } from './health.controller';
import { JsonLogger } from './json-logger';
import { Metrics } from './metrics';
import { Readiness } from './readiness';

@Module({})
export class PlatformModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: PlatformModule,
      global: true,
      controllers: [HealthController],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: JsonLogger, useValue: new JsonLogger(config.instance) },
        { provide: Metrics, useValue: new Metrics() },
        Faults,
        Readiness,
      ],
      exports: [APP_CONFIG, JsonLogger, Metrics, Faults, Readiness],
    };
  }
}
