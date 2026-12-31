import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { VerificationDocType } from '@prisma/client';
import { IsEnum, IsISO8601, IsOptional, IsString, MaxLength } from 'class-validator';

/** Text fields of the multipart upload (the file travels in the `file` part). */
export class UploadDocumentDto {
  @ApiProperty({ enum: VerificationDocType })
  @IsEnum(VerificationDocType)
  docType!: VerificationDocType;

  @ApiPropertyOptional({ description: 'Who issued the document, e.g. "Rwanda FDA" (max 200 chars)' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  issuer?: string;

  @ApiPropertyOptional({ description: 'Licence or certificate number as printed (max 100 chars)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  referenceNumber?: string;

  @ApiPropertyOptional({ description: 'Expiry date (ISO 8601) printed on the document, must be in the future' })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}
