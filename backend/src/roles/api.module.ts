import { type DynamicModule, Module } from '@nestjs/common';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** Web API: two instances behind nginx. */
@Module({})
export class ApiModule {
  static register(config: AppConfig): DynamicModule {
    return { module: ApiModule, imports: [PlatformModule.register(config)] };
  }
}
