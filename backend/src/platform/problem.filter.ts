import { STATUS_CODES } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { JsonLogger } from './json-logger';

/** Every error leaves the service as Problem Details (RFC 9457). */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: JsonLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;

    if (!(exception instanceof HttpException)) {
      const error = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(error.message, error.stack, 'ProblemFilter');
    }

    response.set(headers(exception));
    response
      .status(status)
      .type('application/problem+json')
      .send(
        JSON.stringify({
          type: 'about:blank',
          title: STATUS_CODES[status] ?? 'Error',
          status,
          detail: detail(exception),
          instance: request.path,
        }),
      );
  }
}

/** Only explanations written by the service itself (see problem()) reach the client. */
function detail(exception: unknown): string | undefined {
  const body = exception instanceof HttpException ? exception.getResponse() : undefined;
  const text = typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined;
  return typeof text === 'string' ? text : undefined;
}

function headers(exception: unknown): Record<string, string> {
  const body = exception instanceof HttpException ? exception.getResponse() : undefined;
  const value = typeof body === 'object' ? (body as { headers?: unknown }).headers : undefined;
  return (value ?? {}) as Record<string, string>;
}
