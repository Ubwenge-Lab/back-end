import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
import { DoseEventsService } from './dose-events.service';
import { RecordDoseEventDto } from './dto/dose-event.dto';

@ApiTags('Dose events')
@Controller('dose-events')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.PATIENT)
@ApiBearerAuth()
export class DoseEventsController {
  constructor(private readonly doses: DoseEventsService) {}

  @Post()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Record that a medicine reminder dose was taken or skipped',
    description:
      'Stores only your user id, an opaque reminder id, the scheduled time, the status and when it was recorded: no medicine name, dose or free text. Idempotent on (reminderId, scheduledAt): repeating the call (e.g. an offline retry) returns the same row, and a different status overwrites. Returns 404 while the feature is not enabled on the server.',
  })
  record(@Req() req: any, @Body() dto: RecordDoseEventDto) {
    return this.doses.record(req.user.sub, dto);
  }

  @Get()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({
    summary: 'List your dose events in a time range',
    description: `Newest first by scheduled time. 'from' (inclusive) and 'to' (exclusive) are required ISO 8601 instants; the range may not exceed 62 days. The body is a plain array; X-Total-Count and X-Next-Cursor headers describe the rest.`,
  })
  @ApiQuery({ name: 'from', required: true })
  @ApiQuery({ name: 'to', required: true })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async list(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (!from || !to) throw new BadRequestException('from and to are required');
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.doses.list(req.user.sub, from, to, page),
    );
  }

  @Get('summary')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({
    summary: 'Counts of taken and skipped doses for a day or a week',
    description:
      "Returns only what is stored. The number of doses that were due comes from the app's own schedule. Days are Kigali calendar days (Africa/Kigali); period=week covers 7 days starting at `date`.",
  })
  @ApiQuery({
    name: 'date',
    required: false,
    description: 'YYYY-MM-DD, default today (Kigali)',
  })
  @ApiQuery({ name: 'period', required: false, enum: ['day', 'week'] })
  summary(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('date') date?: string,
    @Query('period') period?: string,
  ) {
    if (period !== undefined && period !== 'day' && period !== 'week')
      throw new BadRequestException('period must be day or week');
    res.setHeader('Cache-Control', 'private, no-store');
    return this.doses.summary(
      req.user.sub,
      date,
      (period as 'day' | 'week') ?? 'day',
    );
  }
}
