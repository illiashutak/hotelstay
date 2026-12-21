import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { DatabaseModule } from '../platform/database';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';
import { ClosingService } from './closing.service';

@Module({
  imports: [DatabaseModule, AccountsModule],
  controllers: [CatalogController],
  providers: [CatalogService, ClosingService],
})
export class CatalogModule {}
