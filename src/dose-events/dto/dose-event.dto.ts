import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsISO8601, IsOptional, IsUUID } from 'class-validator';

export enum DoseStatus {
  TAKEN = 'TAKEN',
  SKIPPED = 'SKIPPED',
}

export class RecordDoseEventDto {
  @ApiProperty({
    description:
      'Opaque id the app generated for the reminder. It names no medicine; the server never learns what the reminder is for.',
    example: '3f0c6a52-6a1e-4c1f-9d5e-0a7b1d2c3e4f',
  })
  @IsUUID()
  reminderId!: string;

  @ApiProperty({
    description:
      'The time the dose was due (ISO 8601 with offset or Z). Not older than 60 days, not more than 1 day ahead.',
    example: '2026-12-31T06:00:00.000Z',
  })
  @IsISO8601({ strict: true })
  scheduledAt!: string;

  @ApiProperty({ enum: DoseStatus })
  @IsEnum(DoseStatus)
  status!: DoseStatus;

  @ApiPropertyOptional({
    description:
      'When the person tapped Taken or Skip, if the call is a delayed offline retry. Defaults to now; cannot be in the future.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  recordedAt?: string;
}
