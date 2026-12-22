import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiTokenGuard } from '../platform/api-token.guard';
import type { ReportRow } from './report-reference';
import { type Job, type Report, ReportService } from './report.service';

@Controller('v1')
@UseGuards(ApiTokenGuard)
export class AnalyticsController {
  constructor(private readonly reports: ReportService) {}

  @Post('reports/main/refresh')
  @HttpCode(202)
  async refresh(): Promise<{ job: Job }> {
    return { job: await this.reports.refresh() };
  }

  @Get('reports/main')
  report(): Promise<Report> {
    return this.reports.report();
  }

  @Get('reports/main/reference')
  reference(): Promise<{ rows: ReportRow[] }> {
    return this.reports.reference();
  }
}
