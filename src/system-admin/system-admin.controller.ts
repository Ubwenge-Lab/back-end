import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { ApiQuery } from '@nestjs/swagger';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
import { cleanFilter } from '../audit/audit.service';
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
import { PushService } from '../notifications/push.service';
import { PushTestDto } from './dto-push-test';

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
    private readonly push: PushService,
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

  @Get('time-mode')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Time-zone switch check: deployment mode vs the data state, next appointments as times only (read-only)',
  })
  getTimeMode() {
    return this.maintenance.getTimeMode();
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

  // ---- Push diagnostics ----

  /**
   * "Push is not arriving": explains why for one account. Diagnosis only unless `send: true`,
   * which sends ONE generic test push. The response never contains a token or a credential.
   */
  @Post('push/test')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Diagnose push for an account and optionally send one test push (SYSTEM_ADMIN only, 5/min, audited as PUSH_TEST). Never returns tokens or credentials; error codes only. The test does not revoke dead tokens.',
  })
  async pushTest(@Req() req: any, @Body() dto: PushTestDto) {
    const { userId, diagnosis } = await this.push.diagnose(dto.email, {
      send: dto.send === true,
    });
    await this.audit.log({
      actorId: req.user?.sub ?? req.user?.id,
      actorRole: req.user?.role,
      action: 'PUSH_TEST',
      targetType: 'USER',
      targetId: userId,
      metadata: {
        send: dto.send === true,
        configured: diagnosis.configured,
        devicesActive: diagnosis.devices.active,
        skippedBecause: diagnosis.send.skippedBecause ?? null,
        sent: diagnosis.send.sent,
        failed: diagnosis.send.failed,
        errorCodes: diagnosis.send.errorCodes,
      },
    });
    return diagnosis;
  }

  // ---- Audit logs (SYSTEM_ADMIN only: SUPER_ADMIN is excluded by the class-level @Roles) ----

  @Get('audit-logs')
  @ApiOperation({
    summary:
      'Audit log browser (newest first). Plain array body; X-Total-Count and X-Next-Cursor headers describe paging. Actor e-mail, IP and user agent are not returned and metadata is redacted. Cache-Control: private, no-store',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  @ApiQuery({ name: 'action', required: false, example: 'LOGIN_SUCCESS' })
  @ApiQuery({ name: 'actorId', required: false })
  @ApiQuery({
    name: 'entity',
    required: false,
    description: 'Target type, e.g. User, APPOINTMENT',
    example: 'APPOINTMENT',
  })
  @ApiQuery({
    name: 'from',
    required: false,
    description: 'ISO instant, or YYYY-MM-DD (start of that Kigali day)',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    description: 'ISO instant, or YYYY-MM-DD (end of that Kigali day)',
  })
  async getAuditLogs(
    @Res({ passthrough: true }) res: Response,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('action') action?: string,
    @Query('actorId') actorId?: string,
    @Query('entity') entity?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const page = parseListPageParams(limit, cursor);
    const result = await this.audit.listPage(
      {
        action: cleanFilter('action', action),
        actorId: cleanFilter('actorId', actorId),
        entity: cleanFilter('entity', entity),
        from: cleanFilter('from', from),
        to: cleanFilter('to', to),
      },
      page,
    );
    return sendListPage(res, result);
  }
}
