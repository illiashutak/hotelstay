import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { AuthController } from './auth.controller';
import { CurrentUserGuard, StaffGuard } from './current-user';
import { Sessions } from './sessions';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [Sessions, CurrentUserGuard, StaffGuard],
  exports: [Sessions, CurrentUserGuard, StaffGuard],
})
export class AccountsModule {}
