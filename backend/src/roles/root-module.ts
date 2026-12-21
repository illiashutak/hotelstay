import type { DynamicModule } from '@nestjs/common';
import type { AppConfig, Role } from '../platform/config';
import { ApiModule } from './api.module';
import { ComputeModule } from './compute.module';
import { ExecutorRoleModule } from './executor.module';

const MODULES: Record<Role, (config: AppConfig) => DynamicModule> = {
  api: (config) => ApiModule.register(config),
  compute: (config) => ComputeModule.register(config),
  executor: (config) => ExecutorRoleModule.register(config),
};

export function rootModule(config: AppConfig): DynamicModule {
  return MODULES[config.role](config);
}
