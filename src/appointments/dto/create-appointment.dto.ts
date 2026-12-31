import { ApiProperty } from '@nestjs/swagger';
import { Matches, IsDateString, IsOptional, IsString } from 'class-validator';

// Seeded ids can have version 0, so the strict RFC check of @IsUUID would refuse them.
const LOOSE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateAppointmentDto {
  @ApiProperty({ example: 'uuid-of-doctor', description: 'Doctor UUID' })
  @Matches(LOOSE_UUID, { message: 'doctorId must be a UUID' })
  doctorId: string;

  @ApiProperty({ example: 'uuid-of-patient', description: 'Patient UUID' })
  @Matches(LOOSE_UUID, { message: 'patientId must be a UUID' })
  patientId: string;

  @ApiProperty({ example: 'uuid-of-hospital', description: 'Hospital UUID' })
  @Matches(LOOSE_UUID, { message: 'hospitalId must be a UUID' })
  hospitalId: string;

  @ApiProperty({
    example: '2026-05-15T09:00:00.000Z',
    description: 'Appointment date and time (ISO 8601)',
  })
  @IsDateString()
  scheduledAt: string;

  @ApiProperty({
    example: 'Chest pain and shortness of breath',
    description: 'Reason for visit',
    required: false,
  })
  @IsOptional()
  @IsString()
  notes?: string;
}
