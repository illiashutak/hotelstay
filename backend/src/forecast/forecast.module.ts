import { Module } from '@nestjs/common';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { ForecastController } from './forecast.controller';
import { ForecastService } from './forecast.service';

@Module({
  controllers: [ForecastController],
  providers: [ForecastService, ApiTokenGuard],
})
export class ForecastModule {}
