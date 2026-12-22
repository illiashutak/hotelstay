import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Partitioners, type Producer } from 'kafkajs';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { Faults } from '../platform/faults';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';
import type { DomainEvent } from '../platform/outbox';
import { publishBatch } from './publish-batch';

/** The only sender of domain events (role publisher). */
@Injectable()
export class OutboxPublisher implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private producer: Producer | undefined;
  private readonly stop = new AbortController();
  private running: Promise<void> = Promise.resolve();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly database: Database,
    private readonly logger: JsonLogger,
    private readonly faults: Faults,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.producer = createKafka(this.config, this.logger).producer({
      createPartitioner: Partitioners.DefaultPartitioner,
    });
    await this.producer.connect();
    this.running = this.run();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stop.abort();
    await this.running;
    await this.producer?.disconnect();
  }

  private async run(): Promise<void> {
    while (!this.stop.signal.aborted) {
      let published = 0;
      try {
        published = await publishBatch(this.database, (events) => this.send(events));
      } catch (error) {
        this.logger.warn(`events not published: ${String(error)}`);
      }
      if (published === 0) {
        await sleep(this.config.outboxPollMs, undefined, { signal: this.stop.signal }).catch(
          () => undefined,
        );
      }
    }
  }

  private async send(events: DomainEvent[]): Promise<void> {
    this.faults.hit('publisher_before_send');
    // acks = all by default: resolves when the broker has the messages
    const messages = (chosen: DomainEvent[]) =>
      chosen.map((event) => ({ key: event.entity_id, value: JSON.stringify(event) }));
    const forUsers = events.filter((event) => event.type === 'notification');
    const domain = events.filter((event) => event.type !== 'notification');
    await this.producer!.sendBatch({
      topicMessages: [
        { topic: this.config.eventsTopic, messages: messages(domain) },
        { topic: this.config.notificationsTopic, messages: messages(forUsers) },
      ].filter((each) => each.messages.length > 0),
    });
    for (const event of events) {
      this.logger.info('event.published', {
        event_id: event.id,
        type: event.type,
        entity_id: event.entity_id,
      });
    }
  }
}
