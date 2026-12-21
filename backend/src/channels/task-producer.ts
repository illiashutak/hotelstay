import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { type Producer, Partitioners } from 'kafkajs';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';

/** Submits tasks to the executors: one message per accepted request. */
@Injectable()
export class TaskProducer implements OnApplicationShutdown {
  private producer: Producer | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  async connect(): Promise<void> {
    this.producer = createKafka(this.config, this.logger).producer({
      createPartitioner: Partitioners.DefaultPartitioner,
    });
    await this.producer.connect();
  }

  /** The task carries only the key of its effect, the same in every attempt. */
  async send(requestId: string): Promise<void> {
    await this.producer!.send({
      topic: this.config.tasksTopic,
      // no message key: tasks are independent and go to the partitions in turn
      messages: [{ value: JSON.stringify({ request_id: requestId }) }],
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.producer?.disconnect();
  }
}
