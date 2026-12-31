import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches } from 'class-validator';

const LOOSE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SearchPatientDto {
  @ApiProperty({
    description: 'National ID or phone number (exact match)',
    example: '0788000000',
  })
  @IsString()
  @Length(4, 64)
  identifier!: string;
}

export class RegisterExistingPatientDto {
  @ApiProperty({ description: 'Patient UUID returned by the search' })
  @IsString()
  @Matches(LOOSE_UUID, { message: 'patientId must be a UUID' })
  patientId!: string;

  @ApiProperty({
    required: false,
    description:
      'Grant token from POST /hospitals/:id/patients/consent/verify. Required for a patient who has no link to this hospital yet.',
  })
  @IsOptional()
  @IsString()
  @Length(20, 200)
  consentToken?: string;
}

export class VerifyPatientConsentDto {
  @ApiProperty({ description: 'Id returned by the consent request' })
  @IsString()
  @Matches(LOOSE_UUID, { message: 'challengeId must be a UUID' })
  challengeId!: string;

  @ApiProperty({ description: 'The 6-digit code the patient read out', example: '123456' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;
}
