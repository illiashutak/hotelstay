import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { problem } from '../platform/problem';
import { CurrentToken, CurrentUser, CurrentUserGuard, type User } from './current-user';
import { type Session, Sessions } from './sessions';

@Controller('v1')
export class AuthController {
  constructor(private readonly sessions: Sessions) {}

  @Post('auth/login')
  @HttpCode(200)
  login(@Body() body: unknown): Promise<Session> {
    const { login, password, ...rest } = (body ?? {}) as Record<string, unknown>;
    if (
      !isCredential(login) ||
      !isCredential(password) ||
      Object.keys(rest).length > 0 ||
      Array.isArray(body)
    ) {
      throw problem(422, 'the body must be {"login": string, "password": string}');
    }
    return this.sessions.login(login, password);
  }

  @Post('auth/logout')
  @HttpCode(204)
  @UseGuards(CurrentUserGuard)
  logout(@CurrentToken() token: string): Promise<void> {
    return this.sessions.logout(token);
  }

  @Get('me')
  @UseGuards(CurrentUserGuard)
  me(@CurrentUser() user: User): User {
    return user;
  }
}

/** Bounded, because scrypt reads the whole password; a NUL cannot be searched for. */
function isCredential(value: unknown): value is string {
  return (
    typeof value === 'string' && value !== '' && value.length <= 200 && !value.includes('\u0000')
  );
}
