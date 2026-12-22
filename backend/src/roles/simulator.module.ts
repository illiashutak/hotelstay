import { type DynamicModule, Module } from '@nestjs/common';
import { SimulatorModule } from '../simulator/simulator.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** The external system of the topic card. */
@Module({})
export class SimulatorRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: SimulatorRoleModule,
      imports: [PlatformModule.register(config), SimulatorModule],
    };
  }
}
