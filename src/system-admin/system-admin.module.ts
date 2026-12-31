import { Module } from '@nestjs/common';
import { SystemAdminController } from './system-admin.controller';
import { SystemAdminService } from './system-admin.service';
import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { JobRunService } from './job-run';
import { AppointmentsModule } from '../appointments/appointments.module';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AppointmentsModule, AuditModule, NotificationsModule],
  controllers: [SystemAdminController],
  providers: [SystemAdminService, SystemAdminMaintenanceService, JobRunService],
  exports: [JobRunService],
})
export class SystemAdminModule {}
