import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class CreateDepartmentDto {
  @ApiProperty({
    example: 'Cardiology',
    description: 'Department name at this hospital (unique per hospital)',
  })
  @IsString()
  @Length(1, 80)
  name!: string;
}
