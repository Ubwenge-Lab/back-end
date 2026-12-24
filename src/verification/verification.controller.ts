import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseEnumPipe,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { VerificationDocType, VerificationSubjectType } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { VerificationService } from './verification.service';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { maxFileBytes } from './verification.config';

const subjectTypePipe = new ParseEnumPipe(VerificationSubjectType);

/**
 * Applicant side: the pharmacy owner, hospital owner or branch manager manages the documents
 * of their OWN subject only (anything else is 404). Files go through the API (memory, then
 * private object storage); no URL is ever returned to the applicant.
 */
@ApiTags('Verification')
@Controller('verification')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.PHARMACY, Role.HOSPITAL_ADMIN, Role.BRANCH_MANAGER)
@ApiBearerAuth()
export class VerificationController {
  constructor(private readonly verification: VerificationService) {}

  @Get('me')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Required and optional document slots with their review status for the subject(s) the caller owns or manages',
  })
  me(@Req() req: any) {
    return this.verification.myChecklists(req.user);
  }

  @Get(':subjectType/:subjectId')
  @Header('Cache-Control', 'private, no-store')
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({ summary: 'Document checklist of one subject (404 unless the caller owns it)' })
  one(
    @Req() req: any,
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
  ) {
    return this.verification.checklistFor(req.user, subjectType, subjectId);
  }

  @Post(':subjectType/:subjectId/documents')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'private, no-store')
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({
    summary:
      'Upload (or replace) a verification document. multipart/form-data: file (PDF/JPEG/PNG/WebP, max 5 MB by default), docType, optional issuer, referenceNumber, expiresAt',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'docType'],
      properties: {
        file: { type: 'string', format: 'binary' },
        docType: { type: 'string', enum: Object.values(VerificationDocType) },
        issuer: { type: 'string' },
        referenceNumber: { type: 'string' },
        expiresAt: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'Stored; status PENDING_REVIEW' })
  @ApiResponse({ status: 400, description: 'Wrong file type (checked on the bytes), missing file, bad docType' })
  @ApiResponse({ status: 409, description: 'The slot already has an ACCEPTED document' })
  @ApiResponse({ status: 413, description: 'File larger than the limit' })
  @ApiResponse({ status: 503, description: 'document storage is not configured' })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: maxFileBytes(), files: 1 },
    }),
  )
  upload(
    @Req() req: any,
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
    @UploadedFile() file: { buffer: Buffer; size: number } | undefined,
    @Body() dto: UploadDocumentDto,
  ) {
    return this.verification.upload(req.user, subjectType, subjectId, file, dto, {
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
  }

  @Delete(':subjectType/:subjectId/documents/:docId')
  @Header('Cache-Control', 'private, no-store')
  @ApiParam({ name: 'subjectType', enum: VerificationSubjectType })
  @ApiOperation({ summary: 'Remove a PENDING_REVIEW or REJECTED document of your own subject' })
  remove(
    @Req() req: any,
    @Param('subjectType', subjectTypePipe) subjectType: VerificationSubjectType,
    @Param('subjectId') subjectId: string,
    @Param('docId') docId: string,
  ) {
    return this.verification.removeOwn(req.user, subjectType, subjectId, docId, {
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
  }
}
