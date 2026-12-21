import { Module } from '@nestjs/common';
import { CurrentUserGuard } from '../accounts/current-user';
import { DatabaseModule } from '../platform/database';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';

@Module({
  imports: [DatabaseModule],
  controllers: [BookingsController],
  providers: [BookingsService, CurrentUserGuard],
})
export class BookingsModule {}
