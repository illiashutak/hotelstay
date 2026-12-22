import { type DynamicModule, Module } from '@nestjs/common';
import { AllocationModule } from '../allocation/allocation.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { ChannelsModule } from '../channels/channels.module';
import { ForecastModule } from '../forecast/forecast.module';
import type { AppConfig } from '../platform/config';
import { MetricsController } from '../platform/metrics.controller';
import { PlatformModule } from '../platform/platform.module';

/** DPC API: partner channels, calculations, reports, coordination resource. */
@Module({})
export class ComputeModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: ComputeModule,
      imports: [
        PlatformModule.register(config),
        ChannelsModule,
        ForecastModule,
        AnalyticsModule,
        AllocationModule,
      ],
      controllers: [MetricsController],
    };
  }
}
