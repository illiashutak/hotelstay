import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { JsonLogger } from './json-logger';
import type { Metrics } from './metrics';

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Gives every response an X-Request-ID and writes one log line per request. Only the route
 * template is logged: never the URL, headers or body, which may carry secrets.
 */
export function requestLog(logger: JsonLogger, metrics: Metrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    const incoming = req.header('x-request-id');
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-ID', requestId);

    res.on('close', () => {
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      metrics.response(res.statusCode, durationMs);
      logger.info('request', {
        request_id: requestId,
        method: req.method,
        route,
        status: res.statusCode,
        duration_ms: durationMs,
        ...(res.writableFinished ? {} : { aborted: true }),
      });
    });
    next();
  };
}
