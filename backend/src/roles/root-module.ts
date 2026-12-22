import type { DynamicModule } from '@nestjs/common';
import type { AppConfig, Role } from '../platform/config';
import { ApiModule } from './api.module';
import { ComputeModule } from './compute.module';
import { CoordinatorRoleModule } from './coordinator.module';
import { ExecutorRoleModule } from './executor.module';
import { GatewayRoleModule } from './gateway.module';
import { PublisherRoleModule } from './publisher.module';
import { SimulatorRoleModule } from './simulator.module';
import { WorkerRoleModule } from './worker.module';

const MODULES: Record<Role, (config: AppConfig) => DynamicModule> = {
  api: (config) => ApiModule.register(config),
  compute: (config) => ComputeModule.register(config),
  executor: (config) => ExecutorRoleModule.register(config),
  publisher: (config) => PublisherRoleModule.register(config),
  worker: (config) => WorkerRoleModule.register(config),
  simulator: (config) => SimulatorRoleModule.register(config),
  gateway: (config) => GatewayRoleModule.register(config),
  coordinator: (config) => CoordinatorRoleModule.register(config),
};

export function rootModule(config: AppConfig): DynamicModule {
  return MODULES[config.role](config);
}
