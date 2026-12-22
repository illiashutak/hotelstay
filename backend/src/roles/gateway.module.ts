import { type DynamicModule, Module } from '@nestjs/common';
import { GatewayModule } from '../notifications/gateway.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** One of the two WebSocket gateways of notifications. */
@Module({})
export class GatewayRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: GatewayRoleModule,
      imports: [PlatformModule.register(config), GatewayModule],
    };
  }
}
