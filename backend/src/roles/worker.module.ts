import { type DynamicModule, Module } from '@nestjs/common';
import { WorkerModule } from '../payments/worker.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** The handler of domain events: it calls the payment gateway. */
@Module({})
export class WorkerRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: WorkerRoleModule,
      imports: [PlatformModule.register(config), WorkerModule],
    };
  }
}
