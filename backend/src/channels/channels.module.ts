import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { ChannelQueue } from './channel-queue';
import { ChannelStore } from './channel-store';
import { ChannelsController } from './channels.controller';
import { EffectReceiver } from './effect-receiver';
import { RoomNightService } from './room-night.service';
import { TaskProducer } from './task-producer';

@Module({
  imports: [DatabaseModule],
  controllers: [ChannelsController],
  providers: [
    ChannelStore,
    ChannelQueue,
    TaskProducer,
    EffectReceiver,
    RoomNightService,
    ApiTokenGuard,
  ],
})
export class ChannelsModule {}
