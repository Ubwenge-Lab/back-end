import { Module } from '@nestjs/common';
import { AppointmentsController } from './appointments.controller';
import { AppointmentRemindersService } from './appointment-reminders.service';
import { AppointmentRemindersCron } from './appointment-reminders.cron';
import { AppointmentsService } from './appointments.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [PrismaModule, NotificationsModule, AuditModule],
  controllers: [AppointmentsController],
  providers: [AppointmentsService, AppointmentRemindersService, AppointmentRemindersCron],
  exports: [AppointmentsService, AppointmentRemindersCron],
})
export class AppointmentsModule {}
