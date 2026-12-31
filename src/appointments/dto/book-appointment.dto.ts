import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';

// Seeded ids can have version 0, so the strict RFC check of @IsUUID would refuse them.
const LOOSE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BookAppointmentDto {
  @ApiProperty({ example: 'uuid-of-doctor' })
  @Matches(LOOSE_UUID, { message: 'doctorId must be a UUID' })
  doctorId: string;

  @ApiProperty({
    example: '2026-05-20T09:00:00+02:00',
    description:
      'Slot datetime in ISO 8601. Doctor schedules and slots are Kigali time (Africa/Kigali, UTC+2). ' +
      'Preferred: send the slot with its Kigali offset (2026-05-20T09:00:00+02:00) or without an offset ' +
      '(2026-05-20T09:00 = Kigali). A trailing Z is the legacy form: the digits are taken as the Kigali slot ' +
      '(09:00Z = the 09:00 slot) until APPOINTMENT_TIME_MODE=TRUE_UTC. See docs/TIMEZONE.md.',
  })
  @IsDateString()
  date: string;

  @ApiProperty({ example: 'Chest pain and shortness of breath' })
  @IsString()
  @IsNotEmpty()
  reason: string;

  @ApiPropertyOptional({ example: 'Patient has history of hypertension' })
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional({ example: 'ONLINE', enum: ['ONLINE', 'IN_PERSON'] })
  @IsOptional()
  @IsString()
  type?: 'ONLINE' | 'IN_PERSON';
}

export class ReceptionistBookAppointmentDto extends BookAppointmentDto {
  @ApiProperty({ example: 'uuid-of-patient' })
  @Matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, {
    message: 'patientId must be a UUID',
  })
  patientId: string;
}
