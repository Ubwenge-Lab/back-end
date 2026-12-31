import {
  Body,
  Controller,
  Get,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import { publicSearchLimit } from '../common/throttling/throttle.config';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { AvailabilityService } from './availability.service';
import {
  AvailabilityQueryDto,
  PublicAvailabilityQueryDto,
  DeliveryQuoteQueryDto,
  UpdateLocationDto,
} from './dto/availability-query.dto';
import { DeliveryQuoteResponseDto } from './dto/delivery-quote-response.dto';

@ApiTags('Availability')
@Controller('availability')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class AvailabilityController {
  constructor(private readonly availability: AvailabilityService) {}

  @Get()
  @Roles(Role.PATIENT)
  @ApiOperation({
    summary:
      'Find nearby branches that have a medicine in stock, ranked by distance and price',
  })
  findNearby(@Query() query: AvailabilityQueryDto) {
    return this.availability.findNearby(query);
  }

  @Public()
  @Throttle({ default: { limit: () => publicSearchLimit(), ttl: 60000 } })
  @Get('public')
  @ApiOperation({
    summary:
      'Guest search (no login): which branches near a point have a medicine in stock. No exact stock counts, nothing stored.',
  })
  findNearbyPublic(@Query() query: PublicAvailabilityQueryDto) {
    return this.availability.findNearbyPublic(query);
  }

  @Get('delivery-quote')
  @Roles(Role.PATIENT)
  @ApiOperation({
    summary: 'Delivery fee and ETA estimate from a branch to the patient',
  })
  @ApiOkResponse({ type: DeliveryQuoteResponseDto })
  deliveryQuote(@Query() query: DeliveryQuoteQueryDto) {
    return this.availability.deliveryQuote(query);
  }

  @Patch('location')
  @Roles(Role.PATIENT)
  @ApiOperation({
    summary:
      'Deprecated no-op: the server never stores location. Returns { stored: false }; send lat/lng with each search instead',
  })
  updateLocation(@Req() req: any, @Body() dto: UpdateLocationDto) {
    return this.availability.storeLocation(req.user.sub, dto);
  }
}
