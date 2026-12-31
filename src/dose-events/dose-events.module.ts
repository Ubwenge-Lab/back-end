import { Module } from '@nestjs/common';
import { DoseEventsController } from './dose-events.controller';
import { DoseEventsService } from './dose-events.service';

@Module({
  controllers: [DoseEventsController],
  providers: [DoseEventsService],
  exports: [DoseEventsService],
})
export class DoseEventsModule {}
