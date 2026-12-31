// backend/src/medications/medications.controller.ts

import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  Req,
  Header,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
import { MedicationsService } from './medications.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { publicSearchLimit } from '../common/throttling/throttle.config';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import {
  CreateMedicationDto,
  UpdateMedicationDto,
  SearchMedicationsDto,
  BulkCreateMedicationDto,
} from './dto';

// Import Throttle decorator for rate limiting
import { Throttle } from '@nestjs/throttler';

@ApiTags('Medications')
@Controller('medications')
export class MedicationsController {
  constructor(private medicationsService: MedicationsService) {}

  // Public - Search medications
  @Get('search')
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // Limit to 20 requests per 1 minute for this route
  @ApiOperation({ summary: 'Search medications across all pharmacies' })
  @UseGuards(OptionalJwtAuthGuard)
  search(@Query() dto: SearchMedicationsDto, @Req() req: any) {
    return this.medicationsService.searchPublic(dto, req.user);
  }

  // Public - autocomplete suggestions (text only, cacheable)
  @Get('suggest')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Header('Cache-Control', 'public, max-age=60')
  @ApiOperation({
    summary:
      'Medicine autocomplete: up to 8 { text, kind, medicationId? }; q min 2 / max 60 chars',
  })
  suggest(@Query('q') q: string) {
    return this.medicationsService.suggest(q);
  }

  // Registry - Search official FDA database (Public)
  @Get('registry/search')
  @Throttle({ default: { limit: 20, ttl: 60000 } }) // Limit to 20 requests per 1 minute for this route
  @ApiOperation({ summary: 'Search FDA medication registry' })
  searchRegistry(@Query('query') query: string) {
    return this.medicationsService.searchRegistry(query);
  }

  // Pharmacy - Get low stock (MUST be before :id route)
  @Get('pharmacy/low-stock')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get low stock medications' })
  getLowStock(@Req() req: any) {
    return this.medicationsService.getLowStock(req.user.sub);
  }

  // Pharmacy - Get out of stock (MUST be before :id route)
  @Get('pharmacy/out-of-stock')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get out of stock medications' })
  getOutOfStock(@Req() req: any) {
    return this.medicationsService.getOutOfStock(req.user.sub);
  }

  // Pharmacy - Get their medications (MUST be before :id route)
  @Get('pharmacy/my-medications')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get pharmacy medications' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Opt-in paging: without limit/cursor the whole list is returned as before (inventory and POS screens search it client-side). With either, at most limit rows (default 100, max ${MAX_LIST_LIMIT}), name order, plus X-Total-Count and X-Next-Cursor headers.`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async getMyMedications(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (limit === undefined && cursor === undefined) {
      return this.medicationsService.findByPharmacyUserId(req.user.sub);
    }
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.medicationsService.findByPharmacyUserIdPage(
        req.user.sub,
        page,
      ),
    );
  }

  // Get medication by ID
  @Get(':id')
  @Throttle({ default: { limit: () => publicSearchLimit(), ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({
    summary:
      'Get medication by ID. Public fields for everyone; stock-management fields only for the owning pharmacy side',
  })
  getMedicationById(@Param('id') id: string, @Req() req: any) {
    return this.medicationsService.findDetailForViewer(id, req.user);
  }

  // Pharmacy - Bulk create/upsert medications from CSV upload
  @Post('bulk')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.PHARMACY, Role.BRANCH_MANAGER)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Bulk create medications from CSV upload' })
  bulkCreate(@Req() req: any, @Body() dto: BulkCreateMedicationDto) {
    return this.medicationsService.bulkCreate(req.user.sub, dto);
  }

  // Pharmacy - Create medication
  @Post()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create medication' })
  create(@Req() req: any, @Body() dto: CreateMedicationDto) {
    return this.medicationsService.create(req.user.sub, dto);
  }

  // Pharmacy - Update medication
  @Put(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update medication' })
  update(
    @Param('id') id: string,
    @Req() req: any,
    @Body() dto: UpdateMedicationDto,
  ) {
    return this.medicationsService.update(id, req.user.sub, dto);
  }

  // Pharmacy - Delete medication
  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    Role.PHARMACY,
    Role.PHARMACIST,
    Role.BRANCH_MANAGER,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete medication' })
  delete(@Param('id') id: string, @Req() req: any) {
    return this.medicationsService.delete(id, req.user.sub);
  }
}
