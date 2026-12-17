import { ApiProperty } from '@nestjs/swagger';

/** Public (guest) view of a pharmacy branch. Deliberately minimal: no owner, licence, stock or staff data. */
export class PublicBranchLocationDto {
  @ApiProperty({ description: 'Branch id' })
  id: string;

  @ApiProperty({ description: 'Pharmacy name - branch name' })
  name: string;

  @ApiProperty()
  address: string;

  @ApiProperty({ nullable: true, description: 'Branch phone number' })
  phone: string | null;

  @ApiProperty()
  latitude: number;

  @ApiProperty()
  longitude: number;

  @ApiProperty({ enum: ['OPEN', 'CLOSED'] })
  status: 'OPEN' | 'CLOSED';

  @ApiProperty({
    nullable: true,
    description: "Today's opening hours in Africa/Kigali, e.g. 08:00-20:00",
  })
  hours: string | null;
}
