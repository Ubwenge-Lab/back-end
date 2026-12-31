import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * Lets anonymous callers through but still resolves `req.user` when a valid bearer token is
 * sent. Used by public routes whose response is a superset for signed-in users (for example
 * exact stock counts). A missing, expired or revoked token is treated as anonymous, never as
 * an error, so it can never grant more than the anonymous view on its own.
 */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser = any>(_err: any, user: any): TUser {
    return (user || null) as TUser;
  }
}
