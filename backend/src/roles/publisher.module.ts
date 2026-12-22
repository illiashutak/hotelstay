import { type DynamicModule, Module } from '@nestjs/common';
import { PublisherModule } from '../payments/publisher.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** The single sender of the events of the outbox. */
@Module({})
export class PublisherRoleModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: PublisherRoleModule,
      imports: [PlatformModule.register(config), PublisherModule],
    };
  }
}
