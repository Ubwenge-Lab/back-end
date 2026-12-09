import {
  IsString,
  IsNotEmpty,
  IsArray,
  ValidateNested,
  IsInt,
  Min,
  IsOptional,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

class HospitalMedicationItemDto {
  @ApiProperty({ example: 'Amoxicillin 500mg' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: '1 capsule' })
  @IsString()
  @IsNotEmpty()
  dosage: string;

  @ApiProperty({ example: '3 times daily' })
  @IsString()
  @IsNotEmpty()
  frequency: string;

  @ApiProperty({ example: '7 days' })
  @IsString()
  @IsNotEmpty()
  duration: string;

  @ApiPropertyOptional({ example: 21 })
  @IsInt()
  @Min(1)
  @IsOptional()
  quantity?: number;
}

export class HospitalIssuePrescriptionDto {
  @ApiPropertyOptional({
    example: 'patient-uuid-here',
    deprecated: true,
    description:
      'Deprecated. Derived from the appointment; if sent it must match it.',
  })
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  patientId?: string;

  @ApiPropertyOptional({
    example: 'hospital-uuid-here',
    deprecated: true,
    description:
      'Deprecated. Derived from the appointment; if sent it must match it.',
  })
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  hospitalId?: string;

  @ApiProperty({ example: 'appointment-uuid-here' })
  @IsString()
  @IsNotEmpty()
  appointmentId: string;

  @ApiPropertyOptional({
    example: 'Hypertension',
    description:
      "Doctor's diagnosis for this prescription. Falls back to the appointment's diagnosis summary.",
  })
  @IsString()
  @IsOptional()
  @MaxLength(500)
  diagnosis?: string;

  @ApiProperty({ type: [HospitalMedicationItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => HospitalMedicationItemDto)
  medications: HospitalMedicationItemDto[];

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsInt()
  @Min(0)
  @IsOptional()
  refillsAllowed?: number;
}
