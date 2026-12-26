import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { PrescriptionRequestsService } from './prescription-requests.service';
import { parseOrigin } from './prescription-origin';
import { CreatePrescriptionRequestDto } from './dto/create-prescription-request.dto';

interface RequestWithUser {
  user: { sub: string; role: string };
}

@ApiTags('Prescription requests')
@Controller('prescription-requests')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.PATIENT)
@ApiBearerAuth()
export class PrescriptionRequestsController {
  constructor(private readonly requests: PrescriptionRequestsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Send one of my scans to a pharmacy branch as a prescription request (idempotent per scan)',
  })
  create(
    @Req() req: RequestWithUser,
    @Body() dto: CreatePrescriptionRequestDto,
  ) {
    return this.requests.create(req.user.sub, dto);
  }

  @Get()
  @ApiOperation({
    summary:
      'My prescriptions with status, rejection reason, branch, typed items and order link',
    description:
      'Each item carries the stored dosage, frequency, duration and instructions, plus an optional `schedule: { timesPerDay, days }` hint for on-device reminders. The hint is parsed conservatively from the free text and is null when the text is unclear; `days` alone may be null.',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['PENDING', 'APPROVED', 'REJECTED'],
  })
  @ApiQuery({
    name: 'lat',
    required: false,
    type: Number,
    description:
      'Optional, with lng: your position (-90..90). Used in memory only to pick the nearest suggested pharmacy; never stored or logged.',
  })
  @ApiQuery({
    name: 'lng',
    required: false,
    type: Number,
    description: 'Optional, with lat (-180..180).',
  })
  @Header('Cache-Control', 'private, no-store')
  list(
    @Req() req: RequestWithUser,
    @Query('status') status?: string,
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
  ) {
    return this.requests.listMine(req.user.sub, status, parseOrigin(lat, lng));
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'One of my prescriptions (same shape as the list, including the item `schedule` hint). 404 for anyone else’s or an unknown id',
  })
  @ApiQuery({ name: 'lat', required: false, type: Number })
  @ApiQuery({ name: 'lng', required: false, type: Number })
  @Header('Cache-Control', 'private, no-store')
  getOne(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
  ) {
    return this.requests.getMine(req.user.sub, id, parseOrigin(lat, lng));
  }
}
