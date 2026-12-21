import { type DynamicModule, Module } from '@nestjs/common';
import { ExecutorModule } from '../executor/executor.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** A node that executes the tasks of compute; only /health is served. */
@Module({})
export class ExecutorRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: ExecutorRoleModule,
      imports: [PlatformModule.register(config), ExecutorModule],
    };
  }
}
