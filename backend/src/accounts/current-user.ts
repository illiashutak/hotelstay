import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { Database } from '../platform/database';
import { problem } from '../platform/problem';

export interface User {
  id: string;
  name: string;
  role: 'user' | 'staff';
}

type AuthenticatedRequest = Request & { user?: User };

/**
 * Who makes the request. Until login exists (lab 3) the caller names a prepared user in
 * X-User-Id; this is not authentication.
 */
@Injectable()
export class CurrentUserGuard implements CanActivate {
  constructor(private readonly database: Database) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const id = request.header('x-user-id');
    const [user] = id
      ? await this.database.query<User & Record<string, unknown>>(
          'SELECT id, name, role FROM app_user WHERE id = $1',
          [id],
        )
      : [];
    if (!user) {
      throw problem(401, 'X-User-Id must name an existing user');
    }
    request.user = user;
    return true;
  }
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): User | undefined =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().user,
);
