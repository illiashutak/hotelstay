import { Body, Controller, Get, HttpCode, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { problem } from '../platform/problem';
import { parseComputeRequest } from './compute-input';
import { type ComputeJob, ForecastService } from './forecast.service';

@Controller('v1/compute')
@UseGuards(ApiTokenGuard)
export class ForecastController {
  constructor(private readonly forecast: ForecastService) {}

  @Post()
  @HttpCode(202)
  start(@Body() body: unknown, @Res({ passthrough: true }) response: Response): ComputeJob {
    const job = this.forecast.start(parseComputeRequest(body));
    response.setHeader('Location', `/v1/compute/${job.id}`);
    return job;
  }

  @Get(':id')
  get(@Param('id') id: string): ComputeJob {
    const job = this.forecast.get(id);
    if (!job) {
      throw problem(404, 'no such calculation');
    }
    return job;
  }
}
