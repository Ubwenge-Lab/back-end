import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class ApprovePharmacyDto {
  @ApiProperty({ description: 'true to approve, false to reject' })
  @IsBoolean()
  approved: boolean;

  @ApiPropertyOptional({ description: 'Reason shown when rejecting' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  rejectionReason?: string;
}
