import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  type OnApplicationShutdown,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { Etcd3 } from 'etcd3';
import { ApiTokenGuard } from '../platform/api-token.guard';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { problem } from '../platform/problem';
import { AllocationService, type Owner } from './allocation.service';
import { createEtcd, type RoleOwner, roleOwner } from './etcd';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads the current owner of the role from etcd. */
@Injectable()
export class RoleReader implements OnApplicationShutdown {
  private readonly etcd: Etcd3;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.etcd = createEtcd(config.etcdUrl);
  }

  async read(): Promise<RoleOwner> {
    try {
      return await roleOwner(this.etcd);
    } catch {
      throw problem(503, 'etcd does not answer', { 'Retry-After': '1' });
    }
  }

  onApplicationShutdown(): void {
    this.etcd.close();
  }
}

/** The owner of the role, the history of the resource and the commands of the coordinators. */
@Controller('v1')
@UseGuards(ApiTokenGuard)
export class AllocationController {
  constructor(
    private readonly allocation: AllocationService,
    private readonly role: RoleReader,
  ) {}

  @Get('coordinator')
  coordinator(): Promise<RoleOwner> {
    return this.role.read();
  }

  @Get('history')
  history() {
    return this.allocation.history();
  }

  @Get('history/check')
  check() {
    return this.allocation.check();
  }

  /** Internal: a new owner of the role registers its generation on the resource. */
  @Post('allocation/generations')
  @HttpCode(200)
  async register(@Body() body: unknown) {
    const owner = parseOwner(body);
    if (!(await this.allocation.register(owner))) {
      throw problem(409, 'a newer generation is registered');
    }
    return owner;
  }

  /** Internal: the bookings the owner has to give a room. */
  @Get('allocation/snapshot')
  snapshot() {
    return this.allocation.snapshot();
  }

  /** Internal: the protected write. */
  @Post('allocation/assignments')
  @HttpCode(200)
  async assign(@Body() body: unknown) {
    const { owner, generation } = parseOwner(body);
    const { booking_id: bookingId, room_no: roomNo } = body as Record<string, unknown>;
    if (typeof bookingId !== 'string' || !UUID.test(bookingId)) {
      throw problem(422, 'booking_id must be the id of a booking');
    }
    if (typeof roomNo !== 'number' || !Number.isInteger(roomNo) || roomNo < 1) {
      throw problem(422, 'room_no must be a positive integer');
    }
    const result = await this.allocation.assign({ owner, generation, bookingId, roomNo });
    if (!result.accepted) {
      throw problem(result.status, result.reason);
    }
    return { assignment_id: result.assignment_id };
  }
}

function parseOwner(body: unknown): Owner {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const { owner, generation } = fields;
  if (typeof owner !== 'string' || owner === '' || owner.length > 64) {
    throw problem(422, 'owner must be a name of 1 to 64 characters');
  }
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw problem(422, 'generation must be a positive integer');
  }
  return { owner, generation };
}
