import { Module } from '@nestjs/common';
import { DatabaseModule } from '../platform/database';
import { NotificationGateway } from './gateway';

@Module({ imports: [DatabaseModule], providers: [NotificationGateway] })
export class GatewayModule {}
