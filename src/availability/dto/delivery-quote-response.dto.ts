import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Response of GET /availability/delivery-quote. When `deliverable` is false only `reason` (and sometimes `distanceKm`) is set. */
export class DeliveryQuoteResponseDto {
  @ApiProperty() deliverable!: boolean;
  @ApiPropertyOptional() reason?: string;
  @ApiPropertyOptional() branchId?: string;
  @ApiPropertyOptional() branchName?: string;
  @ApiPropertyOptional({ nullable: true }) pharmacyName?: string | null;
  @ApiPropertyOptional() distanceKm?: number;
  @ApiPropertyOptional({ description: 'Delivery fee in currency units' }) fee?: number;
  @ApiPropertyOptional({ example: 'RWF' }) currency?: string;
  @ApiPropertyOptional() etaMinutes?: number;
  @ApiPropertyOptional({ description: 'Plain-language basis of the estimate' }) basis?: string;
}
