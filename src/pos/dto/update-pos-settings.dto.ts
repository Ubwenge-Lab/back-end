import { ApiProperty } from '@nestjs/swagger';
import { IsNumber, Max, Min } from 'class-validator';

export class UpdatePosSettingsDto {
  @ApiProperty({
    description:
      'Largest discount, in percent of the sale subtotal, that staff may give without manager approval (0 to 100, at most 2 decimals).',
    minimum: 0,
    maximum: 100,
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  discountCapPercent: number;
}
