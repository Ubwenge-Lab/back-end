// backend/src/auth/dto/register-pharmacy.dto.ts

import {
  IsString,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsDateString,
  Min,
  Max,
  IsOptional,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RegisterPharmacyDto {
  @ApiProperty()
  @IsEmail()
  email: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  password: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  confirmPassword: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  pharmacyName: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  representativeName: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  address: string;

  @ApiProperty({
    description:
      'GPS latitude of pharmacy location, must be between -90 and 90 (required)',
  })
  @IsNotEmpty()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @ApiProperty({
    description:
      'GPS longitude of pharmacy location, must be between -180 and 180 (required)',
  })
  @IsNotEmpty()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @ApiProperty({ description: 'Date of pharmacy incorporation/establishment' })
  @IsDateString()
  dateOfIncorporation: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the RDB_CERTIFICATE document when it is a PDF/JPEG/PNG/WebP (data URL or base64, max 5 MB) and document storage is configured. Prefer uploading the document after sign-up via the `verification.uploadPath` in the response.',
  })
  @IsOptional()
  @IsString()
  rdbCertificate?: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the SECTOR_LICENCE document (same rules as rdbCertificate). Prefer the verification upload endpoints.',
  })
  @IsOptional()
  @IsString()
  pharmacyLicense?: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the RDB_FULL_REGISTRATION document (same rules as rdbCertificate). Prefer the verification upload endpoints.',
  })
  @IsOptional()
  @IsString()
  businessRegistration?: string;
}
