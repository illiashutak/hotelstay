import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadConfig } from './platform/config';
import { configureApp } from './platform/configure-app';
import { JsonLogger } from './platform/json-logger';
import { rootModule } from './roles/root-module';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const app = await NestFactory.create<NestExpressApplication>(rootModule(config), {
    logger: new JsonLogger(config.instance),
  });
  configureApp(app);
  await app.listen(config.port, '0.0.0.0');
  app.get(JsonLogger).info('started', { role: config.role, port: config.port });
}

main().catch((error: unknown) => {
  const stack = error instanceof Error ? error.stack : undefined;
  new JsonLogger(process.env['INSTANCE'] ?? 'backend').error(String(error), stack, 'main');
  process.exit(1);
});
