import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

/** FCM registration tokens are URL-safe strings (letters, digits, `_ - : .`). */
export const DEVICE_TOKEN_PATTERN = /^[A-Za-z0-9_\-:.]{20,4096}$/;

export class RegisterDeviceDto {
  @ApiProperty({
    description:
      'FCM registration token of this device (20-4096 chars: letters, digits, _ - : .). Never returned by the API.',
  })
  @IsString()
  @Matches(DEVICE_TOKEN_PATTERN, { message: 'token has an invalid format' })
  token!: string;

  @ApiProperty({ enum: ['android', 'ios'] })
  @IsIn(['android', 'ios'])
  platform!: 'android' | 'ios';

  @ApiPropertyOptional({ example: '1.4.2' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  appVersion?: string;

  @ApiPropertyOptional({
    description: 'Device UI language, e.g. en, fr, rw (en-US is accepted)',
    example: 'rw',
  })
  @IsOptional()
  @IsString()
  @Length(2, 10)
  locale?: string;
}
