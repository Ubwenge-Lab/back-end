import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { VerificationSubjectType } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, parseListPageParams, sendListPage } from '../common/utils/pagination';
import { VerificationReviewService } from '../verification/verification-review.service';
import {
  AcceptDocumentDto,
  ApproveSubjectDto,
  RejectDocumentDto,
  RejectSubjectDto,
} from '../verification/dto/review.dto';
import { SuperAdminService } from './super-admin.service';

const subjectTypePipe = new ParseEnumPipe(VerificationSubjectType);
const meta = (req: any) => ({ ip: req.ip, userAgent: req.headers?.['user-agent'] });

/**
 * SUPER_ADMIN only (SYSTEM_ADMIN and every other role are denied). Verification documents
 * are sensitive personal data: every open and every review action is audit-logged.
 */
@ApiTags('Super Admin')
@Controller('super-admin/verification')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
@ApiBearerAuth()
export class VerificationReviewController {
  constructor(
    private readonly review: VerificationReviewService,
    private readonly superAdmin: SuperAdminService,
  ) {}

  @Get('documents')
  @ApiOperation({ summary: 'Verification review queue (oldest first). Body is a plain array; X-Total-Count and X-Next-Cursor headers describe paging' })
  @ApiQuery({ name: 'status', required: false, description: 'PENDING_REVIEW (default), ACCEPTED, REJECTED, EXPIRED or ALL' })
  @ApiQuery({ name: 'subjectType', required: false, enum: VerificationSubjectType })
  @ApiQuery({ name: 'limit', required: false, description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})` })
  @ApiQuery({ name: 'cursor', required: false, description: 'Value of the previous response X-Next-Cursor header' })
  async queue(
    @Res({ passthrough: true }) res: Response,
    @Query('status') status?: string,
    @Query('subjectType') subjectType?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const filters = this.review.parseFilters(status, subjectType);
    const page = parseListPageParams(limit, cursor);
    return sendListPage(res, await this.review.queue(filters, page));
  }

  @Get('subjects/:subjectType/:subjectId')
  @Header('Cache-Control', 'private, no-store')
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({ summary: 'Checklist and all documents of one pharmacy, hospital or branch' })
  subject(
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
  ) {
    return this.review.subjectChecklist(subjectType, subjectId);
  }

  @Post('documents/:docId/open')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Get a short-lived (default 5 minutes) signed URL for one document. Audited. Never cache or log the URL' })
  open(@Req() req: any, @Param('docId') docId: string) {
    return this.review.open(req.user, docId, meta(req));
  }

  @Post('documents/:docId/accept')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Accept a document (optional expiresAt, issuer, referenceNumber corrections)' })
  accept(@Req() req: any, @Param('docId') docId: string, @Body() dto: AcceptDocumentDto) {
    return this.review.accept(req.user, docId, dto, meta(req));
  }

  @Post('documents/:docId/reject')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Reject a document with a reason (shown to the applicant)' })
  reject(@Req() req: any, @Param('docId') docId: string, @Body() dto: RejectDocumentDto) {
    return this.review.reject(req.user, docId, dto.reason, meta(req));
  }

  @Post('subjects/:subjectType/:subjectId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({
    summary:
      'Approve a pharmacy, hospital or branch (the operating status). With ENFORCE_VERIFICATION_DOCS=true a new approval needs verificationStatus VERIFIED, otherwise 409',
  })
  approve(
    @Req() req: any,
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
    @Body() dto: ApproveSubjectDto,
  ) {
    return this.superAdmin.approveVerificationSubject(req.user, subjectType, subjectId, dto, meta(req));
  }

  @Post('subjects/:subjectType/:subjectId/reject')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({ summary: 'Reject a pharmacy, hospital or branch with a reason' })
  rejectSubject(
    @Req() req: any,
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
    @Body() dto: RejectSubjectDto,
  ) {
    return this.superAdmin.rejectVerificationSubject(req.user, subjectType, subjectId, dto.reason, meta(req));
  }
}
