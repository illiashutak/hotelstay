import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { DatabaseModule } from '../platform/database';
import { OperationsController } from './operations.controller';
import { OperationsService } from './operations.service';

@Module({
  imports: [DatabaseModule, AccountsModule],
  controllers: [OperationsController],
  providers: [OperationsService],
})
export class OperationsModule {}
