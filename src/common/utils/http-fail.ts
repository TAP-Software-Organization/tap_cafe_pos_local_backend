import { HttpException } from '@nestjs/common';

/// Single place every service throws a client-facing error from, so
/// controllers don't need try/catch boilerplate — Nest's exception filter
/// turns this into the right HTTP status automatically.
export function httpFail(status: number, message: string): never {
  throw new HttpException(message, status);
}
