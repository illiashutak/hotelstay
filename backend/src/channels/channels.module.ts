import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { ChannelQueue } from './channel-queue';
import { ChannelStore } from './channel-store';
import { ChannelsController } from './channels.controller';
import { RoomNightService } from './room-night.service';

@Module({
  imports: [DatabaseModule],
  controllers: [ChannelsController],
  providers: [ChannelStore, ChannelQueue, RoomNightService, ApiTokenGuard],
})
export class ChannelsModule {}
