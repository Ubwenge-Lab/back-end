import { Controller, Get, Header, Query, UseGuards, ParseIntPipe, DefaultValuePipe } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from "@nestjs/swagger";
import { AuditService } from "./audit.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { Role } from "../common/constants/role.enum"

@ApiTags('Audit')
@ApiBearerAuth()
@Controller('audit')
@UseGuards(JwtAuthGuard, RolesGuard)
// DEPRECATED: audit logs belong to the SYSTEM_ADMIN (GET /system-admin/audit-logs). SUPER_ADMIN keeps
// read access to this old route for ONE release so the web can switch; it will then be removed.
@Roles(Role.SUPER_ADMIN, Role.SYSTEM_ADMIN)
export class AuditController {
    constructor(private readonly auditService: AuditService) { }

    @Get('logs')
    @Header('Deprecation', 'true')
    @Header('Link', '</api/system-admin/audit-logs>; rel="successor-version"')
    @Header('Cache-Control', 'private, no-store')
    @ApiOperation({
        deprecated: true,
        summary: 'DEPRECATED: use GET /system-admin/audit-logs (SYSTEM_ADMIN only). Kept for SUPER_ADMIN and SYSTEM_ADMIN for one release, then removed.',
    })
    @ApiQuery({ name: 'action', required: false, example: 'LOGIN_SUCCESS' })
    @ApiQuery({ name: 'actorRole', required: false, example: 'PHARMACY' })
    @ApiQuery({ name: 'targetType', required: false, example: 'User' })
    @ApiQuery({ name: 'outcome', required: false, enum: ['SUCCESS', 'FAILURE'] })
    @ApiQuery({ name: 'limit', required: false, example: 50 })
    @ApiQuery({ name: 'offset', required: false, example: 0 })
    async getLogs(
        @Query('action') action?: string,
        @Query('actorRole') actorRole?: string,
        @Query('targetType') targetType?: string,
        @Query('outcome') outcome?: string,
        @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit?: number,
        @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset?: number,
    ) {
        return this.auditService.findMany({
            action,
            actorRole,
            targetType,
            outcome,
            limit,
            offset,
        });
    }
}
