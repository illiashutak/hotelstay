import { Kafka, logLevel } from 'kafkajs';
import type { AppConfig } from './config';
import type { JsonLogger } from './json-logger';

/** A client of the broker that logs its warnings and errors as the rest of the service does. */
export function createKafka(config: AppConfig, logger: JsonLogger): Kafka {
  return new Kafka({
    clientId: config.instance,
    brokers: config.kafkaBootstrap.split(','),
    logLevel: logLevel.WARN,
    logCreator:
      () =>
      ({ level, log }) => {
        const text = `kafka: ${log.message}${'error' in log ? `: ${String(log['error'])}` : ''}`;
        if (level === logLevel.ERROR) {
          logger.error(text);
        } else {
          logger.warn(text);
        }
      },
  });
}
