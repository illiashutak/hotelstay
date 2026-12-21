import { type DynamicModule, Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './config';
import { HealthController } from './health.controller';
import { JsonLogger } from './json-logger';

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
      ],
      exports: [APP_CONFIG, JsonLogger],
    };
  }
}
