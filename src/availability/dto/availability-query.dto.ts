import { Type } from 'class-transformer';
import {
  IsLatitude,
  IsLongitude,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * "Who near me has this medicine, and what does it cost?"
 *
 * This is the question the patient actually asks; the old search could only be
 * filtered BY pharmacy, which assumed the patient already knew where to look.
 */
export class AvailabilityQueryDto {
  @ApiProperty({ example: 'amoxicillin', description: 'Name or chemical name' })
  @IsString()
  @MinLength(2)
  q: string;

  @ApiProperty({ example: -1.9441 })
  @Type(() => Number)
  @IsNumber()
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 30.0619 })
  @Type(() => Number)
  @IsNumber()
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional({
    example: 5,
    description: 'Radius in km, 0.5–50',
    default: 5,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.5)
  @Max(50)
  radius?: number;

  @ApiPropertyOptional({
    example: 20,
    description: 'Max rows returned',
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(50)
  limit?: number;
}

/**
 * Guest (no account) search: same question, tighter bounds. Location is only
 * used to rank results for this one request and is never stored or logged.
 */
export class PublicAvailabilityQueryDto {
  @ApiProperty({ example: 'amoxicillin', description: 'Name or chemical name' })
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  q: string;

  @ApiProperty({ example: -1.9441 })
  @Type(() => Number)
  @IsNumber()
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 30.0619 })
  @Type(() => Number)
  @IsNumber()
  @IsLongitude()
  lng: number;

  @ApiPropertyOptional({
    example: 5,
    description: 'Radius in km, 0.5-20',
    default: 5,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.5)
  @Max(20)
  radius?: number;

  @ApiPropertyOptional({
    example: 10,
    description: 'Max rows returned, 1-20',
    default: 10,
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class DeliveryQuoteQueryDto {
  @ApiProperty()
  @IsString()
  branchId: string;

  @ApiProperty({ example: -1.9441 })
  @Type(() => Number)
  @IsNumber()
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 30.0619 })
  @Type(() => Number)
  @IsNumber()
  @IsLongitude()
  lng: number;
}

export class UpdateLocationDto {
  @ApiProperty({ example: -1.9441 })
  @Type(() => Number)
  @IsNumber()
  @IsLatitude()
  lat: number;

  @ApiProperty({ example: 30.0619 })
  @Type(() => Number)
  @IsNumber()
  @IsLongitude()
  lng: number;

  @ApiProperty({
    example: true,
    description:
      'Must be true. Location is only stored when the patient explicitly allows it for this request.',
  })
  @IsOptional()
  consent?: boolean;
}
