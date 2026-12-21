import { HttpException } from '@nestjs/common';

/** An error with an explanation for the client, sent as Problem Details by ProblemFilter. */
export function problem(status: number, detail: string): HttpException {
  return new HttpException({ detail }, status);
}
