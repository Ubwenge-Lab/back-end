// backend/src/auth/strategies/jwt-refresh.strategy.ts

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, StrategyOptionsWithRequest } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { PrincipalValidator } from '../principal-validator.service';
import { extractRefreshToken } from '../refresh-cookie';

@Injectable()
export class JwtRefreshStrategy extends PassportStrategy(
  Strategy,
  'jwt-refresh',
) {
  constructor(
    private configService: ConfigService,
    private principalValidator: PrincipalValidator,
  ) {
    const secret = configService.get<string>('JWT_REFRESH_SECRET');
    if (!secret) throw new Error('JWT_REFRESH_SECRET is not defined');

    super({
      jwtFromRequest: (req: Request) => extractRefreshToken(req) ?? null,
      secretOrKey: secret,
      passReqToCallback: true,
    } as StrategyOptionsWithRequest);
  }

  async validate(req: Request, payload: any) {
    // Same token the strategy verified: the bearer token, or the web cookie
    // (only when it passed the origin and custom header checks).
    const refreshToken = extractRefreshToken(req);
    if (!refreshToken) throw new UnauthorizedException('No refresh token');

    // Active user, active staff/branch, and matching tokenVersion (Daybreak H).
    const user = await this.principalValidator.validate(
      payload.sub,
      payload.tv,
      { checkVersion: true, sessionId: payload.sid },
    );

    // Tokens issued before per-device sessions still rely on the stored hash.
    if (!payload.sid && !user.refreshToken) {
      throw new UnauthorizedException();
    }

    return {
      sub: user.id,
      email: user.email,
      role: user.role,
      refreshToken,
      ...(payload.hospitalId != null && { hospitalId: payload.hospitalId }),
    };
  }
}
