import { IsNumber, Max, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class SetVerifiedCoverageDto {
  @ApiProperty({
    description: 'Adjudicated coverage percentage (0-100), set by an administrator',
    minimum: 0,
    maximum: 100,
    example: 80,
  })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  coveragePercentage: number;
}
