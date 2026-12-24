import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, Matches } from 'class-validator';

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
}
