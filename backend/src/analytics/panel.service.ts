import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { Database } from '../platform/database';
import { JsonLogger } from '../platform/json-logger';
import { createKafka } from '../platform/kafka';
import { problem } from '../platform/problem';
import { finalizedWindows, parseStayEvent, type StayEvent, type Window } from './windows';

export interface StreamWindow extends Window {
  batch_id: number;
  written_at: string;
}

@Injectable()
export class PanelService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly database: Database,
    private readonly logger: JsonLogger,
  ) {}

  /** What the streaming job has finalized. */
  async stream(): Promise<StreamWindow[]> {
    const rows = await this.database.query<{
      hotel_id: string;
      window_start: Date;
      window_end: Date;
      check_ins: bigint;
      batch_id: bigint;
      written_at: Date;
    }>(
      `SELECT hotel_id, window_start, window_end, check_ins, batch_id, written_at
         FROM panel_window WHERE stream = $1 ORDER BY window_start, hotel_id`,
      [this.config.streamName],
    );
    return rows.map((row) => ({
      hotel_id: row.hotel_id,
      window_start: row.window_start.toISOString(),
      window_end: row.window_end.toISOString(),
      check_ins: Number(row.check_ins),
      batch_id: Number(row.batch_id),
      written_at: row.written_at.toISOString(),
    }));
  }

  /** The same events, read from the start of the topic and computed at once. */
  async batch(): Promise<Window[]> {
    return finalizedWindows(await this.readTopic(), this.config.watermarkMinutes);
  }

  private async readTopic(): Promise<StayEvent[]> {
    if (!this.config.kafkaBootstrap) {
      throw problem(503, 'Kafka is not configured');
    }
    const kafka = createKafka(this.config, this.logger);
    const admin = kafka.admin();
    await admin.connect();
    const groupId = `panel-batch-${randomUUID()}`;
    const consumer = kafka.consumer({ groupId, maxWaitTimeInMs: 200 });
    try {
      const offsets = await admin.fetchTopicOffsets(this.config.stayTopic);
      // where each partition ends now; later events are not part of this calculation
      const remaining = new Map(
        offsets.filter((o) => o.high > o.low).map((o) => [o.partition, Number(o.high) - 1]),
      );
      const events: StayEvent[] = [];
      if (remaining.size === 0) {
        return events;
      }
      await consumer.connect();
      await consumer.subscribe({ topic: this.config.stayTopic, fromBeginning: true });
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(problem(503, 'the topic is too slow')), 30_000);
        consumer
          .run({
            autoCommit: false,
            eachMessage: ({ partition, message }) => {
              const last = remaining.get(partition);
              if (last !== undefined && Number(message.offset) <= last) {
                const event = parseStayEvent(String(message.value));
                if (event) {
                  events.push(event);
                }
                if (Number(message.offset) === last) {
                  remaining.delete(partition);
                }
              }
              if (remaining.size === 0) {
                clearTimeout(timeout);
                resolve();
              }
              return Promise.resolve();
            },
          })
          .catch(reject);
      });
      return events;
    } finally {
      await consumer.disconnect();
      // the group of one request leaves nothing behind
      await admin.deleteGroups([groupId]).catch(() => undefined);
      await admin.disconnect();
    }
  }
}
