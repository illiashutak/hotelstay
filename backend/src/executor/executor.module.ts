import { Module } from '@nestjs/common';
import { TaskExecutor } from './task-executor';

@Module({ providers: [TaskExecutor] })
export class ExecutorModule {}
