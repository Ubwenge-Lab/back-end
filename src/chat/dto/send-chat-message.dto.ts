import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';

export class SendChatMessageDto {
  @ApiProperty({
    description: 'Message text, trimmed server-side, 1-2000 characters',
  })
  @IsString()
  content: string;

  @ApiPropertyOptional({
    description:
      'Client-generated id for retry-safe sends (same as the Idempotency-Key header)',
  })
  @IsOptional()
  @IsString()
  clientMessageId?: string;
}
