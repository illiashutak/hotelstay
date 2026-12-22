import { type DynamicModule, Module } from '@nestjs/common';
import { CoordinatorModule } from '../allocation/coordinator.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** One of the two room allocators. */
@Module({})
export class CoordinatorRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: CoordinatorRoleModule,
      imports: [PlatformModule.register(config), CoordinatorModule],
    };
  }
}
