import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';
import { REQUEST_ID_PATTERN } from './system-admin.maintenance.service';

export class RequestLookupQueryDto {
  @ApiProperty({
    description:
      'Value of the x-request-id response header / error correlation id',
    example: '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
  })
  @Matches(REQUEST_ID_PATTERN, {
    message:
      'requestId must be 8-128 characters: letters, digits, dot, underscore or dash',
  })
  requestId!: string;
}
