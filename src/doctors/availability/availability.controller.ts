import { Controller, Get, Param, Query, ParseUUIDPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AvailabilityService } from './availability.service';
import { GetAvailabilityDto } from '../dto/get-availability.dto';
import { publicSlotsLimit } from '../../common/throttling/throttle.config';

@Controller('doctors')
export class AvailabilityController {
  constructor(private readonly availabilityService: AvailabilityService) {}

  @Get(':id/slots')
  @Throttle({ default: { limit: () => publicSlotsLimit(), ttl: 60000 } })
  async getAvailableSlots(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: GetAvailabilityDto,
  ) {
    return this.availabilityService.calculateSlots(id, query.date);
  }
}
