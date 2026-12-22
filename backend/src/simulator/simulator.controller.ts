import { Controller, Get, Headers, HttpCode, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { problem } from '../platform/problem';
import { Simulator } from './simulator';

@Controller()
export class SimulatorController {
  constructor(private readonly simulator: Simulator) {}

  @Post('charge')
  @HttpCode(200)
  async charge(
    @Headers('idempotency-key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<object> {
    if (typeof key !== 'string' || !key) {
      throw problem(400, 'the Idempotency-Key header is required');
    }
    const answer = await this.simulator.operate(key);
    if ('result' in answer) {
      return answer.result;
    }
    response.status(503).setHeader('Retry-After', String(answer.retryAfterS));
    return { status: 'unavailable', key };
  }

  @Get('effects')
  effects(@Query('key') key: unknown): object {
    return this.simulator.report([key ?? []].flat().map(String));
  }

  @Post('admin/unavailable')
  @HttpCode(200)
  unavailable(@Query('seconds') seconds: unknown): object {
    const value = seconds === undefined ? 10 : Number(seconds);
    if (!(value >= 0 && value <= 3600)) {
      throw problem(422, 'seconds must be a number from 0 to 3600');
    }
    this.simulator.unavailable(value);
    return { unavailable_for_s: value };
  }

  @Post('admin/reset')
  @HttpCode(200)
  reset(): object {
    if (!this.simulator.reset()) {
      throw problem(409, 'operations are in progress; reset after they finish');
    }
    return { reset: true };
  }
}
