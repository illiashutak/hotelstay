import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { problem } from '../platform/problem';
import { Sessions, type User } from './sessions';

export type { User };

type AuthenticatedRequest = Request & { user?: User; token?: string };

/** Who makes the request: the owner of the session named by `Authorization: Bearer`. */
@Injectable()
export class CurrentUserGuard implements CanActivate {
  constructor(private readonly sessions: Sessions) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const [scheme, token] = (request.header('authorization') ?? '').split(' ');
    const user = scheme === 'Bearer' && token ? await this.sessions.user(token) : undefined;
    if (!user) {
      throw problem(401, 'log in first: the session is missing, ended or unknown', {
        'WWW-Authenticate': 'Bearer',
      });
    }
    request.user = user;
    request.token = token;
    return true;
  }
}

/** A function of the hotel's staff; used after CurrentUserGuard. */
@Injectable()
export class StaffGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.switchToHttp().getRequest<AuthenticatedRequest>().user?.role !== 'staff') {
      throw problem(403, 'only the staff of the hotel may do this');
    }
    return true;
  }
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): User | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().user,
);

export const CurrentToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().token,
);
