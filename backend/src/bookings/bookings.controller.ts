import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, CurrentUserGuard, type User } from '../accounts/current-user';
import { problem } from '../platform/problem';
import type { Booking } from './booking';
import { parseBookingChange, parseCreateBooking } from './booking-input';
import { type BookingPage, BookingsService } from './bookings.service';
import { requireKey } from './idempotency';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

@Controller('v1/bookings')
@UseGuards(CurrentUserGuard)
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Post()
  async create(
    @CurrentUser() user: User,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Booking> {
    const idempotencyKey = requireKey(key);
    const booking = await this.bookings.create(user, parseCreateBooking(body), idempotencyKey);
    response.setHeader('Location', `/v1/bookings/${booking.id}`);
    return booking;
  }

  @Get()
  list(
    @CurrentUser() user: User,
    @Query('cursor') cursor: unknown,
    @Query('limit') limit: unknown,
  ): Promise<BookingPage> {
    if (cursor !== undefined && typeof cursor !== 'string') {
      throw problem(400, 'the cursor is damaged');
    }
    return this.bookings.list(user, cursor, parseLimit(limit));
  }

  @Get(':id')
  get(@CurrentUser() user: User, @Param('id') id: string): Promise<Booking> {
    return this.bookings.get(user, id);
  }

  @Patch(':id')
  change(
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Booking> {
    return this.bookings.rename(user, id, parseBookingChange(body).guestName);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: User, @Param('id') id: string): Promise<Booking> {
    return this.bookings.cancel(user, id);
  }
}

function parseLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_LIMIT;
  }
  const limit = typeof value === 'string' && /^[0-9]{1,3}$/.test(value) ? Number(value) : 0;
  if (limit < 1 || limit > MAX_LIMIT) {
    throw problem(422, `limit must be from 1 to ${MAX_LIMIT}`);
  }
  return limit;
}
