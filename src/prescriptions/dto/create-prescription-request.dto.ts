import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

// Seeded ids can have version 0, so the strict RFC check of @IsUUID would refuse them.
const LOOSE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreatePrescriptionRequestDto {
  @ApiProperty({
    description:
      "One of the caller's own scans (POST /scans), not yet attached to a prescription",
  })
  @Matches(LOOSE_UUID, { message: 'scanId must be a UUID' })
  scanId: string;

  @ApiProperty({
    description: 'Pharmacy branch that should review the prescription',
  })
  @Matches(LOOSE_UUID, { message: 'branchId must be a UUID' })
  branchId: string;

  @ApiPropertyOptional({
    description: 'Optional note for the pharmacist',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
