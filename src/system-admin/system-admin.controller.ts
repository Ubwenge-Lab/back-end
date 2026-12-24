import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { SystemAdminService } from './system-admin.service';
import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { RequestLookupQueryDto } from './dto-request-lookup';

@ApiTags('System Admin')
@Controller('system-admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SYSTEM_ADMIN)
@ApiBearerAuth()
export class SystemAdminController {
  constructor(
    private readonly systemAdminService: SystemAdminService,
    private readonly maintenance: SystemAdminMaintenanceService,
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
}
