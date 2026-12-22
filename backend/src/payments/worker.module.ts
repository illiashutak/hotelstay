import { Module } from '@nestjs/common';
import { RoomAssignmentHandler } from '../bookings/room-assignment';
import { DatabaseModule } from '../platform/database';
import { EventConsumer } from './event-consumer';
import { Gateway } from './gateway';
import { PrepaymentHandler } from './prepayment-handler';

@Module({
  imports: [DatabaseModule],
  providers: [Gateway, PrepaymentHandler, RoomAssignmentHandler, EventConsumer],
})
export class WorkerModule {}
