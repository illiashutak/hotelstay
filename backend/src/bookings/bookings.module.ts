import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { DatabaseModule } from '../platform/database';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
import { IdempotencyCleanup } from './idempotency-cleanup';

@Module({
  imports: [DatabaseModule, AccountsModule],
  controllers: [BookingsController],
  providers: [BookingsService, IdempotencyCleanup],
})
export class BookingsModule {}
