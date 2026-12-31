import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class AcceptDocumentDto {
  @ApiPropertyOptional({ description: 'Expiry date (ISO 8601) read from the document; must be in the future' })
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;

  @ApiPropertyOptional({ description: 'Correct the issuer if the applicant entered it wrongly (max 200)' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  issuer?: string;

  @ApiPropertyOptional({ description: 'Correct the reference number (max 100)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  referenceNumber?: string;
}

export class RejectDocumentDto {
  @ApiProperty({ description: 'Why the document is rejected (shown to the applicant, max 500)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}

export class ApproveSubjectDto {
  @ApiPropertyOptional({ description: 'Internal note (max 500)' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RejectSubjectDto {
  @ApiProperty({ description: 'Why the application is rejected (max 500)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
