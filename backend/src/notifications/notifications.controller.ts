import { Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentToken, CurrentUser, CurrentUserGuard, type User } from '../accounts/current-user';
import { problem } from '../platform/problem';
import type { Notification } from './notification';
import { NotificationsService, type Ticket } from './notifications.service';

@Controller('v1')
@UseGuards(CurrentUserGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('me/notifications')
  async list(
    @CurrentUser() user: User,
    @Query('after') after: unknown,
    @Query('limit') limit: unknown,
  ): Promise<{ items: Notification[] }> {
    return {
      items: await this.notifications.list(
        user.id,
        integer('after', after, 0, 0, Number.MAX_SAFE_INTEGER),
        integer('limit', limit, 50, 1, 100),
      ),
    };
  }

  @Get('me/notifications/head')
  async head(@CurrentUser() user: User): Promise<{ position: number }> {
    return { position: await this.notifications.head(user.id) };
  }

  @Post('ws-tickets')
  ticket(@CurrentUser() user: User, @CurrentToken() token: string): Promise<Ticket> {
    return this.notifications.createTicket(user.id, token);
  }
}

function integer(name: string, value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) {
    return fallback;
  }
  const number = typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : -1;
  if (number < min || number > max) {
    throw problem(422, `${name} must be an integer from ${min} to ${max}`);
  }
  return number;
}
