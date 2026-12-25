import {
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { SystemAdminService } from './system-admin.service';
import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { RequestLookupQueryDto } from './dto-request-lookup';
import { AppointmentRemindersCron } from '../appointments/appointment-reminders.cron';
import { AuditService } from '../audit/audit.service';

@ApiTags('System Admin')
@Controller('system-admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SYSTEM_ADMIN)
@ApiBearerAuth()
export class SystemAdminController {
  constructor(
    private readonly systemAdminService: SystemAdminService,
    private readonly maintenance: SystemAdminMaintenanceService,
    private readonly remindersCron: AppointmentRemindersCron,
    private readonly audit: AuditService,
  ) {}

  // Super admin sees the same platform stats; the user list below stays system-admin only.
  @Roles(Role.SYSTEM_ADMIN, Role.SUPER_ADMIN)
  @Get('stats')
  @ApiOperation({ summary: 'Get System Admin dashboard stats' })
  getDashboardStats() {
    return this.systemAdminService.getDashboardStats();
  }

  @Get('users')
  @ApiOperation({ summary: 'Get all platform users' })
  getAllUsers() {
    return this.systemAdminService.getAllUsers();
  }

  // ---- Maintenance (read-only, SYSTEM_ADMIN only via the class-level @Roles) ----

  @Get('health')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'API version, uptime, DB/Redis ping, migrations and last scheduled-job runs',
  })
  getHealth() {
    return this.maintenance.getHealth();
  }

  @Get('setup-check')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Configuration checklist (booleans and non-secret flags only)',
  })
  getSetupCheck() {
    return this.maintenance.getSetupCheck();
  }

  @Get('usage')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Aggregate platform usage counts' })
  getUsage() {
    return this.maintenance.getUsage();
  }

  @Get('errors/lookup')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Find a Sentry search link and audit rows for a request id',
  })
  lookupRequest(@Query() query: RequestLookupQueryDto) {
    return this.maintenance.lookupRequest(query.requestId);
  }

  // ---- Jobs ----

  /**
   * Runs the appointment-reminder job once, now. For an external free scheduler (with this
   * admin's token) when the in-process cron cannot run, e.g. a sleeping free web service.
   * Idempotent: every reminder is claimed once in reminder_log, so extra calls send nothing new.
   * Works even when APPOINTMENT_REMINDERS_ENABLED=false (an explicit call is an explicit choice).
   */
  @Post('jobs/appointment-reminders/run')
  @HttpCode(200)
  @Throttle({ default: { limit: 12, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Run the appointment-reminder job now (SYSTEM_ADMIN only, idempotent, audited)',
  })
  async runAppointmentReminders(@Req() req: any) {
    const result = await this.remindersCron.tracked();
    await this.audit.log({
      actorId: req.user?.sub ?? req.user?.id,
      actorRole: req.user?.role,
      action: 'JOB_RUN_TRIGGERED',
      targetType: 'JOB',
      targetId: 'appointment-reminders',
      metadata: { considered: result?.considered, sent: result?.sent },
    });
    return { job: 'appointment-reminders', ...result };
  }
}
