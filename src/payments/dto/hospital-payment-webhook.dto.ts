import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export enum HospitalPaymentWebhookStatus {
  SUCCESSFUL = 'SUCCESSFUL',
  FAILED = 'FAILED',
}

export class HospitalPaymentWebhookDto {
  @ApiProperty({ description: 'HospitalInvoice ID to settle' })
  @IsString()
  @IsNotEmpty()
  invoiceId: string;

  @ApiProperty({ enum: HospitalPaymentWebhookStatus })
  @IsEnum(HospitalPaymentWebhookStatus)
  status: HospitalPaymentWebhookStatus;

  @ApiProperty({ description: 'Provider transaction reference (idempotency key)' })
  @IsString()
  @IsNotEmpty()
  @Length(4, 128)
  transactionRef: string;

  @ApiProperty({ description: 'Amount paid, in major units' })
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000)
  amount: number;

  @ApiProperty({ example: 'RWF' })
  @IsString()
  @Length(3, 3)
  currency: string;
}
