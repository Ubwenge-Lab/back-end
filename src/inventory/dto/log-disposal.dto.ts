import { IsInt, Min, IsNotEmpty, IsString, IsOptional, IsIn } from 'class-validator';

export class LogDisposalDto {
  @IsString()
  @IsNotEmpty()
  itemId: string;

  /** Ignored: the name is taken from the stock record. Kept optional for old clients. */
  @IsString()
  @IsOptional()
  itemName?: string;

  /** Only used by SUPER_ADMIN for "Hospital Drug"; hospital staff are bound to their own hospital. */
  @IsString()
  @IsOptional()
  hospitalId?: string;

  @IsString()
  @IsIn(['Hospital Consumable', 'Hospital Drug', 'Pharmacy Medication'])
  itemType: string;

  @IsInt({ message: 'Quantity must be an integer' })
  @Min(1, { message: 'Quantity must be at least 1' })
  @IsNotEmpty()
  quantity: number;

  @IsString()
  @IsNotEmpty()
  method: string;

  @IsString()
  @IsOptional()
  notes?: string;
}
