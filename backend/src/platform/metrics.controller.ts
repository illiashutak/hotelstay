import { Controller, Get, Header } from '@nestjs/common';
import { Metrics } from './metrics';

@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: Metrics) {}

  @Get()
  snapshot(): Record<string, unknown> {
    return this.metrics.snapshot();
  }

  @Get('prom')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  prometheus(): string {
    return this.metrics.prometheus();
  }
}
