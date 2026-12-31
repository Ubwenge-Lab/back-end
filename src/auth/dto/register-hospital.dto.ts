import {
  IsString,
  IsEmail,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsDateString,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RegisterHospitalDto {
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
  hospitalName: string;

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

  @ApiProperty()
  @IsNumber()
  @IsOptional()
  latitude?: number;

  @ApiProperty()
  @IsNumber()
  @IsOptional()
  longitude?: number;

  @ApiProperty()
  @IsDateString()
  @IsOptional()
  dateOfIncorporation?: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the RDB_CERTIFICATE document when it is a PDF/JPEG/PNG/WebP (data URL or base64, max 5 MB) and document storage is configured. Prefer uploading the document after sign-up via the `verification.uploadPath` in the response.',
  })
  @IsString()
  @IsOptional()
  rdbCertificate?: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the SECTOR_LICENCE document (MOH facility licence). Prefer the verification upload endpoints.',
  })
  @IsString()
  @IsOptional()
  hospitalLicense?: string;

  @ApiPropertyOptional({
    deprecated: true,
    description:
      'DEPRECATED. Optional. Stored as the RDB_FULL_REGISTRATION document. Prefer the verification upload endpoints.',
  })
  @IsString()
  @IsOptional()
  businessRegistration?: string;
}
