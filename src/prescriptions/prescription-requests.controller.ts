import {
  Body,
  Controller,
  Get,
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
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['PENDING', 'APPROVED', 'REJECTED'],
  })
  list(@Req() req: RequestWithUser, @Query('status') status?: string) {
    return this.requests.listMine(req.user.sub, status);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'One of my prescriptions (same shape as the list). 404 for anyone else’s or an unknown id',
  })
  getOne(@Req() req: RequestWithUser, @Param('id') id: string) {
    return this.requests.getMine(req.user.sub, id);
  }
}
