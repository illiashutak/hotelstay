import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { PanelService, type StreamWindow } from './panel.service';
import type { ReportRow } from './report-reference';
import { type Job, type Report, ReportService } from './report.service';
import type { Window } from './windows';

@Controller('v1')
@UseGuards(ApiTokenGuard)
export class AnalyticsController {
  constructor(
    private readonly reports: ReportService,
    private readonly panel: PanelService,
  ) {}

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

  @Get('panel')
  async windows(): Promise<{ windows: StreamWindow[] }> {
    return { windows: await this.panel.stream() };
  }

  @Get('panel/batch')
  async batch(): Promise<{ windows: Window[] }> {
    return { windows: await this.panel.batch() };
  }
}
