import { Module } from '@nestjs/common';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { DatabaseModule } from '../platform/database';
import { AnalyticsController } from './analytics.controller';
import { PanelService } from './panel.service';
import { ReportService } from './report.service';

@Module({
  imports: [DatabaseModule],
  controllers: [AnalyticsController],
  providers: [ReportService, PanelService, ApiTokenGuard],
})
export class AnalyticsModule {}
