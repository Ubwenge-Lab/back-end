import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Matches,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class QuietHoursDto {
  @ApiPropertyOptional({ example: '22:00', description: 'UTC, HH:MM' })
  @IsString()
  @Matches(HM, { message: 'start must be HH:MM' })
  start!: string;

  @ApiPropertyOptional({
    example: '07:00',
    description: 'UTC, HH:MM; may be earlier than start (wraps midnight)',
  })
  @IsString()
  @Matches(HM, { message: 'end must be HH:MM' })
  end!: string;
}

export class UpdateNotificationPrefsDto {
  @ApiPropertyOptional({
    description: 'Master switch for push on all your devices',
  })
  @IsOptional()
  @IsBoolean()
  pushEnabled?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  appointmentReminders?: boolean;

  @ApiPropertyOptional({
    description:
      'Stored for the mobile app, which schedules medication reminders on the device; the server sends none.',
  })
  @IsOptional()
  @IsBoolean()
  medicationReminders?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    type: () => QuietHoursDto,
    description:
      'Push stays silent in this UTC window; null turns quiet hours off. The in-app list is unaffected.',
  })
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @ValidateNested()
  @Type(() => QuietHoursDto)
  quietHours?: QuietHoursDto | null;
}
