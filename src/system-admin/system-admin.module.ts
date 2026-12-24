import { Module } from '@nestjs/common';
import { SystemAdminController } from './system-admin.controller';
import { SystemAdminService } from './system-admin.service';
import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { JobRunService } from './job-run';

@Module({
  controllers: [SystemAdminController],
  providers: [SystemAdminService, SystemAdminMaintenanceService, JobRunService],
  exports: [JobRunService],
})
export class SystemAdminModule {}
