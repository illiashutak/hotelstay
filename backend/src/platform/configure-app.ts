import type { NestExpressApplication } from '@nestjs/platform-express';
import { JsonLogger } from './json-logger';
import { ProblemFilter } from './problem.filter';
import { requestLog } from './request-log.middleware';

/** HTTP behaviour shared by all roles; call before the application is initialised. */
export function configureApp(app: NestExpressApplication): void {
  const logger = app.get(JsonLogger);
  app.disable('x-powered-by');
  // ETag is set only where the contract defines one
  app.set('etag', false);
  // registered before init, so it also covers requests that fail in the body parser
  app.use(requestLog(logger));
  app.useGlobalFilters(new ProblemFilter(logger));
  app.enableShutdownHooks();
}
