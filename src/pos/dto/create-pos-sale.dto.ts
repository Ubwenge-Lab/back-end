// backend/src/pos/dto/create-pos-sale.dto.ts

import {
  IsString,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsNumber,
  IsEnum,
  IsOptional,
  ValidateNested,
  Min,
  IsInt,
  IsBoolean,
  IsEmail,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PosSaleItemDto {
  @ApiProperty({ description: 'Medication ID' })
  @IsString()
  medicationId: string;

  @ApiProperty({ description: 'Quantity to sell', minimum: 1 })
  @IsInt()
  @Min(1)
  quantity: number;
}

/** A manager (or pharmacy owner / pharmacist) confirming a sale at the counter with their own sign-in. */
export class PosApprovalDto {
  @ApiProperty({ description: 'Approver sign-in email' })
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty({ description: 'Approver sign-in password (verified, never stored or logged)' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  password: string;
}

export class CreatePosSaleDto {
  @ApiProperty({ type: [PosSaleItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PosSaleItemDto)
  items: PosSaleItemDto[];

  @ApiProperty({
    enum: ['MTN_MOMO', 'AIRTEL_MONEY', 'CARD', 'INSURANCE', 'CASH'],
    description: 'Payment method',
  })
  @IsEnum(['MTN_MOMO', 'AIRTEL_MONEY', 'CARD', 'INSURANCE', 'CASH'])
  paymentMethod: 'MTN_MOMO' | 'AIRTEL_MONEY' | 'CARD' | 'INSURANCE' | 'CASH';

  @ApiProperty({ description: 'Amount received from customer' })
  @IsNumber()
  @Min(0)
  amountReceived: number;

  @ApiPropertyOptional({ description: 'Optional discount amount' })
  @IsNumber()
  @Min(0)
  @IsOptional()
  discount?: number;

  @ApiPropertyOptional({
    description:
      'Reason for the discount. Required whenever discount is above 0 (3 to 200 characters).',
    minLength: 3,
    maxLength: 200,
  })
  @IsString()
  @MaxLength(200)
  @IsOptional()
  discountReason?: string;

  @ApiPropertyOptional({
    description:
      'Approver sign-in. Needed when the discount is above the pharmacy cap and the seller is not a branch manager, or when a prescription-only item is sold without a prescription and the seller is not a pharmacist.',
    type: PosApprovalDto,
  })
  @ValidateNested()
  @Type(() => PosApprovalDto)
  @IsOptional()
  approval?: PosApprovalDto;

  @ApiPropertyOptional({
    description:
      'A pharmacist (the seller, or the approver) confirms the prescription-only items without a prescription on file.',
  })
  @IsBoolean()
  @IsOptional()
  pharmacistConfirmed?: boolean;

  @ApiPropertyOptional({
    description: 'Walk-in patient name (if unregistered)',
  })
  @IsString()
  @IsOptional()
  patientName?: string;

  @ApiPropertyOptional({ description: 'Walk-in patient phone' })
  @IsString()
  @IsOptional()
  patientPhone?: string;

  @ApiPropertyOptional({ description: 'Registered patient ID (if available)' })
  @IsString()
  @IsOptional()
  patientId?: string;

  @ApiPropertyOptional({
    description: 'Linked prescription ID (if patient presents one)',
  })
  @IsString()
  @IsOptional()
  prescriptionId?: string;

  @ApiPropertyOptional({ description: 'Sale notes or remarks' })
  @IsString()
  @IsOptional()
  notes?: string;
}
