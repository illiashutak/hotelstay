import { Body, Controller, Get, HttpCode, Param, Post, Put, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { problem } from '../platform/problem';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { parseChannelBooking, REQUEST_ID } from './channel-input';
import { ChannelQueue } from './channel-queue';
import { ChannelStore } from './channel-store';
import { toChannelBooking } from './channel-view';
import { EffectReceiver } from './effect-receiver';
import { type RoomNightState, RoomNightService } from './room-night.service';

@Controller('v1')
@UseGuards(ApiTokenGuard)
export class ChannelsController {
  constructor(
    private readonly queue: ChannelQueue,
    private readonly store: ChannelStore,
    private readonly roomNight: RoomNightService,
    private readonly receiver: EffectReceiver,
  ) {}

  @Post('channel-bookings')
  @HttpCode(202)
  async create(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const input = parseChannelBooking(body);
    const receivedNs = await this.queue.accept(input);
    response.setHeader('Location', `/v1/channel-bookings/${input.requestId}`);
    return toChannelBooking({
      request_id: input.requestId,
      room_type_id: input.roomTypeId,
      check_in: input.checkIn,
      nights: input.nights,
      state: 'queued',
      reason: null,
      booking_id: null,
      received_ns: receivedNs,
      started_ns: null,
      finished_ns: null,
      delivered_ns: null,
    });
  }

  @Get('channel-bookings/:id')
  async get(@Param('id') id: string) {
    const row = REQUEST_ID.test(id) ? await this.store.deliver(id) : undefined;
    if (!row) {
      throw problem(404, 'no such request');
    }
    return toChannelBooking(row);
  }

  /** Internal: an executor delivers the effect of a task. Repeating the call is safe. */
  @Put('channel-effects/:id')
  async applyEffect(@Param('id') id: string) {
    const effect = REQUEST_ID.test(id) ? await this.receiver.apply(id) : undefined;
    if (!effect) {
      throw problem(404, 'no such request');
    }
    return effect;
  }

  @Get('room-night/:id')
  state(@Param('id') id: string): Promise<RoomNightState> {
    return this.roomNight.state(id);
  }
}
