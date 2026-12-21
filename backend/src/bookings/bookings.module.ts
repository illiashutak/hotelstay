import { Module } from '@nestjs/common';
import { CurrentUserGuard } from '../accounts/current-user';
import { DatabaseModule } from '../platform/database';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';
import { IdempotencyCleanup } from './idempotency-cleanup';

@Module({
  imports: [DatabaseModule],
  controllers: [BookingsController],
  providers: [BookingsService, CurrentUserGuard, IdempotencyCleanup],
})
export class BookingsModule {}
