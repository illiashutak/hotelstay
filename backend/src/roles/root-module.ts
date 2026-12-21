import type { DynamicModule } from '@nestjs/common';
import type { AppConfig, Role } from '../platform/config';
import { ApiModule } from './api.module';
import { ComputeModule } from './compute.module';

const MODULES: Record<Role, (config: AppConfig) => DynamicModule> = {
  api: (config) => ApiModule.register(config),
  compute: (config) => ComputeModule.register(config),
};

export function rootModule(config: AppConfig): DynamicModule {
  return MODULES[config.role](config);
}
