import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class UploadBranchLicenseDto {
  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. A licence as a PDF/JPEG/PNG/WebP data URL or base64 (max 5 MB) is stored as the SECTOR_LICENCE document when document storage is configured. Prefer POST /verification/BRANCH/{id}/documents.',
  })
  @IsOptional()
  @IsString()
  pharmacyLicense?: string;
}
