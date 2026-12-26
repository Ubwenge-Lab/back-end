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
import { Type, Transform } from 'class-transformer';
import {
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Trim, normalise newlines, strip control characters. Empty -> undefined. */
export function cleanInstructions(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029]/g, '')
    .trim();
  return cleaned === '' ? undefined : cleaned;
}

@ValidatorConstraint({ name: 'noHtml', async: false })
class NoHtmlConstraint implements ValidatorConstraintInterface {
  validate(value: unknown) {
    return typeof value !== 'string' || !/<\/?[a-z!][^>]*>?/i.test(value);
  }
  defaultMessage() {
    return 'instructions must be plain text (no HTML)';
  }
}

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

  @ApiPropertyOptional({
    example: 'Take after meals. Finish the full course.',
    maxLength: 500,
    description:
      'Free-text instructions for this line (plain text, trimmed, control characters stripped, max 500). When absent the API derives "dosage, frequency, for duration".',
  })
  @IsOptional()
  @Transform(({ value }) => cleanInstructions(value))
  @IsString()
  @MaxLength(500)
  @Validate(NoHtmlConstraint)
  instructions?: string;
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
