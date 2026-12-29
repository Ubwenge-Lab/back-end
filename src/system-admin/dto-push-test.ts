import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsOptional, MaxLength } from 'class-validator';

export class PushTestDto {
  @ApiProperty({
    description:
      'E-mail of the account to test (the caller or any user). Not echoed back.',
    example: 'patient@example.com',
  })
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({
    default: false,
    description:
      "true: send ONE generic test push to the account's active devices. false/omitted: diagnosis only, nothing is sent.",
  })
  @IsOptional()
  @IsBoolean()
  send?: boolean;
}
