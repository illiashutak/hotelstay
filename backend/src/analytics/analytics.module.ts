import { Module } from '@nestjs/common';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { AnalyticsController } from './analytics.controller';
import { ReportService } from './report.service';

@Module({
  controllers: [AnalyticsController],
  providers: [ReportService, ApiTokenGuard],
})
export class AnalyticsModule {}
