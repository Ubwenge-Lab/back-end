import { Module } from '@nestjs/common';
import { DoseEventsController } from './dose-events.controller';
import { DoseEventPurgeCron } from './dose-event-purge.cron';
import { DoseEventsService } from './dose-events.service';

@Module({
  controllers: [DoseEventsController],
  providers: [DoseEventsService, DoseEventPurgeCron],
  exports: [DoseEventsService],
})
export class DoseEventsModule {}
