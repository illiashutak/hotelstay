/**
 * Delivers the events of the broker to the handler (role worker). The offset is committed only
 * after the handler has committed. As in the executor, WORKERS consumers take one event each.
 */
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Consumer, EachMessagePayload } from 'kafkajs';
import { RoomAssignmentHandler } from '../bookings/room-assignment';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';
import type { DomainEvent } from '../platform/outbox';
import { PrepaymentHandler } from './prepayment-handler';

@Injectable()
export class EventConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private consumers: Consumer[] = [];

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly handler: PrepaymentHandler,
    private readonly rooms: RoomAssignmentHandler,
    private readonly logger: JsonLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const kafka = createKafka(this.config, this.logger);
    this.consumers = Array.from({ length: this.config.workers }, () =>
      kafka.consumer({
        groupId: this.config.workerGroup,
        sessionTimeout: 8000,
        heartbeatInterval: 1000,
      }),
    );
    await Promise.all(
      this.consumers.map(async (consumer) => {
        await consumer.connect();
        await consumer.subscribe({ topic: this.config.eventsTopic, fromBeginning: true });
        await consumer.run({
          autoCommit: false,
          eachMessage: (payload) => this.deliver(consumer, payload),
        });
      }),
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all(this.consumers.map((consumer) => consumer.disconnect()));
  }

  private async deliver(consumer: Consumer, payload: EachMessagePayload): Promise<void> {
    const { topic, partition, message } = payload;
    const event = parseEvent(message.value);
    if (event) {
      this.logger.info('event.received', { event_id: event.id, type: event.type, partition });
      await (event.type === 'room.assigned'
        ? this.rooms.handle(event)
        : this.handler.handle(event, () => payload.heartbeat()));
    } else {
      this.logger.error(`not a domain event at ${topic}/${partition}/${message.offset}, skipped`);
    }
    await consumer.commitOffsets([
      { topic, partition, offset: String(BigInt(message.offset) + 1n) },
    ]);
  }
}

function parseEvent(value: Buffer | null): DomainEvent | undefined {
  try {
    const event = JSON.parse(String(value)) as Partial<DomainEvent> | null;
    return event?.id && event.type && event.data ? (event as DomainEvent) : undefined;
  } catch {
    return undefined;
  }
}
