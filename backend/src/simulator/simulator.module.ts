import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { Simulator } from './simulator';
import { SimulatorController } from './simulator.controller';

@Module({
  controllers: [SimulatorController],
  providers: [
    {
      provide: Simulator,
      inject: [APP_CONFIG, JsonLogger],
      useFactory: (config: AppConfig, logger: JsonLogger) =>
        new Simulator(config.simulator, (event, fields) => logger.info(`sim.${event}`, fields)),
    },
  ],
})
export class SimulatorModule {}
