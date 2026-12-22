import { type DynamicModule, Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { BookingsModule } from '../bookings/bookings.module';
import { CatalogModule } from '../catalog/catalog.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OperationsModule } from '../payments/operations.module';
import type { AppConfig } from '../platform/config';
import { PlatformModule } from '../platform/platform.module';

/** Web API: two instances behind nginx. */
@Module({})
export class ApiModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: ApiModule,
      imports: [
        PlatformModule.register(config),
        AccountsModule,
        CatalogModule,
        BookingsModule,
        OperationsModule,
        NotificationsModule,
      ],
    };
  }
}
