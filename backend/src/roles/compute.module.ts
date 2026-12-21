import { type DynamicModule, Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import type { AppConfig } from '../platform/config';
import { MetricsController } from '../platform/metrics.controller';
import { PlatformModule } from '../platform/platform.module';

/** DPC API: partner channels, calculations, reports, coordination resource. */
@Module({})
export class ComputeModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: ComputeModule,
      imports: [PlatformModule.register(config), ChannelsModule],
      controllers: [MetricsController],
    };
  }
}
