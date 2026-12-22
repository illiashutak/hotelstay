import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, CurrentUserGuard, type User } from '../accounts/current-user';
import { requireKey } from '../bookings/idempotency';
import { problem } from '../platform/problem';
import { finished, type Operation, RETRY_AFTER_S } from './operation';
import { OperationsService } from './operations.service';

@Controller('v1')
@UseGuards(CurrentUserGuard)
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @Post('bookings/:id/prepayments')
  @HttpCode(202)
  async prepay(
    @CurrentUser() user: User,
    @Param('id') bookingId: string,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Operation> {
    const idempotencyKey = requireKey(key);
    requireEmpty(body);
    const operation = await this.operations.prepay(user, bookingId, idempotencyKey);
    response.setHeader('Location', `/v1/operations/${operation.id}`);
    response.setHeader('Retry-After', String(RETRY_AFTER_S));
    return operation;
  }

  @Get('operations/:op')
  async get(
    @CurrentUser() user: User,
    @Param('op') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Operation> {
    const operation = await this.operations.get(user, id);
    if (!finished(operation.status)) {
      response.setHeader('Retry-After', String(RETRY_AFTER_S));
    }
    return operation;
  }
}

/** The amount is the server's business: the request carries nothing. */
function requireEmpty(body: unknown): void {
  if (body === undefined) {
    return;
  }
  const empty =
    typeof body === 'object' && body !== null && !Array.isArray(body) && !Object.keys(body).length;
  if (!empty) {
    throw problem(422, 'the body of a prepayment must be empty or {}');
  }
}
