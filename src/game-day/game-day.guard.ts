import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { gameDayEnabled } from './game-day.config';

/** Second line of defence: even if the module is loaded, answer 404 unless the switch is on and not production. */
@Injectable()
export class GameDayEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!gameDayEnabled()) throw new NotFoundException();
    return true;
  }
}
