// backend/src/auth/strategies/jwt.strategy.ts

import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import {
  ExtractJwt,
  Strategy,
  StrategyOptionsWithoutRequest,
} from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrincipalValidator } from '../principal-validator.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private configService: ConfigService,
    private principalValidator: PrincipalValidator,
  ) {
    const secret = configService.get<string>('JWT_SECRET');
    if (!secret) throw new Error('JWT_SECRET is not defined');

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: secret,
      passReqToCallback: false,
    } as StrategyOptionsWithoutRequest);
  }

  async validate(payload: any) {
    // Active user, active staff/branch, and matching tokenVersion (Daybreak H).
    const user = await this.principalValidator.validate(
      payload.sub,
      payload.tv,
      { checkVersion: true, sessionId: payload.sid },
    );

    return {
      sub: user.id,
      ...(payload.sid != null && { sid: payload.sid }),
      email: user.email,
      role: user.role,
      ...(payload.hospitalId != null && { hospitalId: payload.hospitalId }),
      ...(payload.specialization != null && { specialization: payload.specialization }),
    };
  }
}
