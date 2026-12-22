import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { OutboxPublisher } from './outbox-publisher';

@Module({ imports: [DatabaseModule], providers: [OutboxPublisher] })
export class PublisherModule {}
