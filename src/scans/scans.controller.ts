import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { parseIdempotencyKey } from '../common/idempotency/idempotency.util';
import { ScansService } from './scans.service';
import { SCAN_MAX_BYTES } from './scan.util';

interface RequestWithUser {
  user: { sub: string; role: string };
}

@ApiTags('Scans')
@Controller('scans')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class ScansController {
  constructor(private readonly scans: ScansService) {}

  @Post()
  @Roles(
    Role.PATIENT,
    Role.PHARMACIST,
    Role.CASHIER,
    Role.BRANCH_MANAGER,
    Role.NURSE,
    Role.DOCTOR,
    Role.HOSPITAL_ADMIN,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Upload a prescription scan (PDF/JPEG/PNG/WebP, max 8 MB). Patients own the scan; staff must pass prescriptionId',
  })
  @ApiResponse({ status: 201, description: 'Scan stored' })
  @ApiResponse({
    status: 413,
    description:
      'The uploaded file is larger than the 8 MB limit (multer rejects it before the handler runs; a bad file type stays 400).',
  })
  @ApiHeader({
    name: 'idempotency-key',
    required: false,
    description:
      'Optional UUID, generated once per upload intent and reused on retries. The same user + same key + the same file content and same prescriptionId within 24 hours returns the ORIGINAL scan record (HTTP 201, same shape) and stores no second object, even for parallel requests. Same key + a different file or prescriptionId: 422. A key that is not a UUID: 400. Without the header every upload stores a new scan.',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        prescriptionId: { type: 'string', format: 'uuid' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: SCAN_MAX_BYTES, files: 1 },
    }),
  )
  upload(
    @Req() req: RequestWithUser,
    @UploadedFile() file: { buffer: Buffer; size: number } | undefined,
    @Body('prescriptionId') prescriptionId?: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    if (prescriptionId !== undefined && prescriptionId !== '') {
      if (!/^[0-9a-f-]{36}$/i.test(prescriptionId)) {
        throw new BadRequestException('prescriptionId must be a UUID');
      }
    }
    return this.scans.upload(req.user, file, prescriptionId || undefined, key);
  }

  @Get('mine')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'List my scans' })
  mine(@Req() req: RequestWithUser) {
    return this.scans.listMine(req.user.sub);
  }

  @Get('prescription/:prescriptionId')
  @ApiOperation({
    summary: 'List scans of a prescription the caller is allowed to read',
  })
  forPrescription(
    @Req() req: RequestWithUser,
    @Param('prescriptionId', ParseUUIDPipe) prescriptionId: string,
  ) {
    return this.scans.listForPrescription(prescriptionId, req.user);
  }

  @Get(':id/url')
  @ApiOperation({ summary: 'Short-lived (5 minute) signed URL for a scan' })
  url(@Req() req: RequestWithUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.scans.signedUrl(id, req.user);
  }

  @Patch(':id/link')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Link my scan to one of my prescriptions' })
  link(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body('prescriptionId', ParseUUIDPipe) prescriptionId: string,
  ) {
    return this.scans.linkToPrescription(id, prescriptionId, req.user);
  }

  @Delete(':id')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Delete my scan (soft delete + object removal)' })
  remove(@Req() req: RequestWithUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.scans.remove(id, req.user);
  }
}
