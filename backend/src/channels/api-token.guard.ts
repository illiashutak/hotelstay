import { createHash, timingSafeEqual } from 'node:crypto';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { problem } from '../platform/problem';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Every /v1 route of compute needs `Authorization: Bearer <API_TOKEN>`. */
@Injectable()
export class ApiTokenGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const header = context.switchToHttp().getRequest<Request>().header('authorization') ?? '';
    const [scheme, token] = header.split(' ', 2);
    // digests have equal length, so the comparison takes the same time for any token
    if (
      scheme?.toLowerCase() === 'bearer' &&
      timingSafeEqual(digest(token ?? ''), digest(this.config.apiToken))
    ) {
      return true;
    }
    throw problem(401, 'an API token is required', { 'WWW-Authenticate': 'Bearer' });
  }
}
