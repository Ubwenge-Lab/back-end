// backend/src/upload/upload.controller.ts

import {
  Controller,
  Post,
  Delete,
  UseInterceptors,
  UploadedFile,
  Body,
  Get,
  Query,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiOperation,
  ApiConsumes,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { uploadOptions } from '../common/upload-options';
import { UploadService, UploadOptions } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';

type MulterFile = {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
};

const MB = 1024 * 1024;
const DOC_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'application/pdf'] as const;
const IMAGE_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'] as const;
const DIAG_TYPES = [...DOC_TYPES, 'application/dicom', 'application/octet-stream', 'image/x-dicom'] as const;

const LEGACY_Q = {
  name: 'legacy',
  required: false,
  description:
    'Send legacy=1 to get the old inline data URI even when document storage is configured.',
} as const;

const opts = (req: any, legacy?: string): UploadOptions => ({
  userId: req?.user?.sub ?? req?.user?.id,
  legacy: legacy === '1' || legacy === 'true',
});

@ApiTags('Upload')
@Controller('upload')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class UploadController {
  constructor(private uploadService: UploadService) {}

  @Post('prescription')
  @ApiQuery(LEGACY_Q)
  @ApiOperation({ summary: 'Upload prescription. With document storage: returns a storage reference (`url`/`ref`) + storageKey + short-lived previewUrl; otherwise a data URI' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', uploadOptions({ maxBytes: 10 * MB, allowedTypes: DOC_TYPES })))
  async uploadPrescription(@UploadedFile() file: MulterFile, @Req() req: any, @Query('legacy') legacy?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.uploadService.uploadPrescription(file, opts(req, legacy));
  }

  // POST /upload/license
  @Post('license')
  @ApiQuery(LEGACY_Q)
  @ApiOperation({
    summary: 'Upload pharmacy/branch license. With document storage: storage reference + storageKey + previewUrl; otherwise a data URI',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', uploadOptions({ maxBytes: 10 * MB, allowedTypes: DOC_TYPES })))
  async uploadLicense(@UploadedFile() file: MulterFile, @Req() req: any, @Query('legacy') legacy?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.uploadService.uploadLicense(file, opts(req, legacy));
    // Returns { url, fileName, fileType, sizeKb }
    // Frontend: send url to PUT /auth/branch/upload-license as { pharmacyLicense: url }
  }

  // POST /upload/medication-image
  @Post('medication-image')
  @ApiOperation({ summary: 'Upload medication image (always an inline data URI: small images shown in lists)' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', uploadOptions({ maxBytes: 5 * MB, allowedTypes: IMAGE_TYPES })))
  async uploadMedicationImage(@UploadedFile() file: MulterFile) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.uploadService.uploadMedicationImage(file);
    // Returns { url, fileName, fileType, sizeKb }
    // Frontend: use url as imageUrl when creating/updating medication
  }

  // POST /upload/diagnostic-result
  @Post('diagnostic-result')
  @ApiQuery(LEGACY_Q)
  @Roles(Role.TECHNICIAN, Role.NURSE, Role.DOCTOR, Role.HOSPITAL_ADMIN)
  @UseGuards(RolesGuard)
  @ApiOperation({
    summary: 'Upload laboratory or radiology diagnostic result (PDF, DICOM, images) up to 20MB. With document storage: storage reference; otherwise a data URI',
  })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', uploadOptions({ maxBytes: 20 * MB, allowedTypes: DIAG_TYPES })))
  async uploadDiagnosticResult(@UploadedFile() file: MulterFile, @Req() req: any, @Query('legacy') legacy?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.uploadService.uploadDiagnosticResult(file, opts(req, legacy));
  }

  // GET /upload/preview?ref=...
  @Get('preview')
  @ApiOperation({
    summary: 'Fresh short-lived signed URL for a document reference you uploaded (never store the URL)',
  })
  @ApiQuery({ name: 'ref', required: true })
  async preview(@Query('ref') ref: string, @Req() req: any) {
    if (!ref) throw new BadRequestException('ref is required');
    return this.uploadService.previewFor(ref, opts(req).userId as string);
  }

  // DELETE /upload/file
  @Delete('file')
  @ApiOperation({
    summary: 'Discard an uploaded document reference that is not attached to any record (legacy values: no-op)',
  })
  async deleteFile(@Body('fileUrl') fileUrl: string, @Req() req: any) {
    const r = await this.uploadService.deleteFile(fileUrl, opts(req).userId);
    return { message: 'File reference removed', deleted: r.deleted };
  }
}
