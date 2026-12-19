import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/** Body for DELETE /patients/me — the literal word DELETE guards against accidents. */
export class DeleteAccountDto {
  @ApiProperty({ example: 'DELETE', description: 'Type DELETE to confirm' })
  @IsIn(['DELETE'], { message: 'Type DELETE to confirm.' })
  confirm!: string;

  @ApiPropertyOptional({ description: 'Optional reason for leaving' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
