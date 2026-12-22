import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from './config';
import { JsonLogger } from './json-logger';
import { Metrics } from './metrics';
import { ProblemFilter } from './problem.filter';
import { Readiness } from './readiness';
import { requestLog } from './request-log.middleware';

/** HTTP behaviour shared by all roles; call before the application is initialised. */
export function configureApp(app: NestExpressApplication): void {
  const logger = app.get(JsonLogger);
  app.disable('x-powered-by');
  // ETag is set only where the contract defines one
  app.set('etag', false);
  const readiness = app.get(Readiness);
  readiness.server = app.getHttpServer();
  // a client that keeps the connection must take its next request elsewhere
  app.use((_request: Request, response: Response, next: NextFunction) => {
    if (readiness.draining) {
      response.setHeader('Connection', 'close');
    }
    next();
  });
  // registered before init, so it also covers requests that fail in the body parser
  app.use(requestLog(logger, app.get(Metrics)));
  app.useGlobalFilters(new ProblemFilter(logger));
  const config = app.get<AppConfig>(APP_CONFIG);
  if (config.role === 'api') {
    app.enableCors({
      origin: [config.clientOrigin],
      methods: ['GET', 'POST', 'PATCH'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'Idempotency-Key'],
      exposedHeaders: ['Location', 'X-Request-ID', 'Retry-After'],
    });
  }
  app.enableShutdownHooks();
}
