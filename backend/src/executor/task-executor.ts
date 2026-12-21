/**
 * An executor node of lab 3. It takes tasks from the broker, makes the slow call of the card and
 * delivers the effect to compute; it changes no resource itself. The offset of a task is
 * committed only after that, so a task of a node that died is given to another one.
 *
 * A node runs WORKERS consumers, one task each: a single kafkajs consumer does not fetch again
 * until every batch of the last fetch is done, so it would run fewer tasks than it may.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Consumer, EachMessagePayload } from 'kafkajs';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Faults } from '../platform/faults';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';

interface Effect {
  decision: string;
  deliveries: number;
}

@Injectable()
export class TaskExecutor implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private consumers: Consumer[] = [];
  private closing = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
    private readonly faults: Faults,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const kafka = createKafka(this.config, this.logger);
    this.consumers = Array.from({ length: this.config.workers }, () =>
      kafka.consumer({
        groupId: this.config.executorsGroup,
        // a node that died is left out, and its tasks given to others, after this long
        sessionTimeout: 8000,
        heartbeatInterval: 1000,
      }),
    );
    await Promise.all(
      this.consumers.map(async (consumer) => {
        await consumer.connect();
        await consumer.subscribe({ topic: this.config.tasksTopic, fromBeginning: true });
        await consumer.run({
          autoCommit: false,
          eachMessage: (payload) => this.execute(consumer, payload),
        });
      }),
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.closing = true;
    await Promise.all(this.consumers.map((consumer) => consumer.disconnect()));
  }

  private async execute(consumer: Consumer, payload: EachMessagePayload): Promise<void> {
    const { topic, partition, message } = payload;
    const { request_id: requestId } = JSON.parse(String(message.value)) as { request_id: string };
    this.logger.info('task.started', { request_id: requestId, partition, offset: message.offset });
    const { slowCallMinMs: min, slowCallMaxMs: max } = this.config;
    await sleep(min + Math.random() * (max - min));
    const effect = await this.deliver(requestId, () => payload.heartbeat());
    // the effect is recorded, the task is not acknowledged yet
    this.faults.hit('after_effect_before_ack');
    await consumer.commitOffsets([
      { topic, partition, offset: String(BigInt(message.offset) + 1n) },
    ]);
    this.logger.info('task.done', {
      request_id: requestId,
      decision: effect?.decision ?? 'unknown_request',
      deliveries: effect?.deliveries,
    });
  }

  /** Repeats until compute answers; the key of the effect is the same every time. */
  private async deliver(
    requestId: string,
    heartbeat: () => Promise<void>,
  ): Promise<Effect | undefined> {
    for (let delay = 200; ; delay = Math.min(delay * 2, 2000)) {
      await heartbeat();
      try {
        const response = await fetch(`${this.config.computeUrl}/v1/channel-effects/${requestId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${this.config.apiToken}` },
          signal: AbortSignal.timeout(5000),
        });
        if (response.status === 200) {
          return (await response.json()) as Effect;
        }
        if (response.status === 404) {
          return undefined;
        }
        throw new Error(`compute answered ${response.status}`);
      } catch (error) {
        this.logger.warn(`effect of ${requestId} not delivered: ${String(error)}`);
        if (this.closing) {
          throw error; // not acknowledged: the task is given out again
        }
        await sleep(delay);
      }
    }
  }
}
