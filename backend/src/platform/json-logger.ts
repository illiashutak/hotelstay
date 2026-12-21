import type { LoggerService } from '@nestjs/common';

export type LogSink = (line: string) => void;

const toStdout: LogSink = (line) => {
  process.stdout.write(line);
};

/** One JSON object per line; also used as the NestJS application logger. */
export class JsonLogger implements LoggerService {
  constructor(
    private readonly instance: string,
    private readonly sink: LogSink = toStdout,
  ) {}

  info(message: string, fields: Record<string, unknown> = {}): void {
    this.write('info', message, fields);
  }

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, context(params));
  }

  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, context(params));
  }

  error(message: unknown, ...params: unknown[]): void {
    const stack = params.length > 1 ? params[0] : undefined;
    this.write('error', message, { ...context(params), stack });
  }

  private write(level: string, message: unknown, fields: Record<string, unknown>): void {
    const entry = {
      time: new Date().toISOString(),
      level,
      instance: this.instance,
      message,
      ...fields,
    };
    this.sink(`${JSON.stringify(entry)}\n`);
  }
}

/** NestJS passes the context name as the last optional parameter. */
function context(params: unknown[]): Record<string, unknown> {
  const last = params.at(-1);
  return typeof last === 'string' ? { context: last } : {};
}
