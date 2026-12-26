import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { SystemAdminModule } from '../system-admin/system-admin.module';
import { GameDayController } from './game-day.controller';
import { GameDayEnabledGuard } from './game-day.guard';
import { GameDayService } from './game-day.service';

/** Imported by AppModule only when gameDayEnabled() (GAME_DAY_ENABLED=true and not production). */
@Module({
  imports: [AuditModule, SystemAdminModule],
  controllers: [GameDayController],
  providers: [GameDayService, GameDayEnabledGuard],
})
export class GameDayModule {}
