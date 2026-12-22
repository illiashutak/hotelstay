import { Module } from '@nestjs/common';
import { CoordinatorService } from './coordinator.service';

@Module({ providers: [CoordinatorService] })
export class CoordinatorModule {}
