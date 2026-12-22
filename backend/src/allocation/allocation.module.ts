import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { AllocationController, RoleReader } from './allocation.controller';
import { AllocationService } from './allocation.service';

/** The resource of the coordinated role, inside compute. */
@Module({
  imports: [DatabaseModule],
  controllers: [AllocationController],
  providers: [AllocationService, RoleReader],
})
export class AllocationModule {}
