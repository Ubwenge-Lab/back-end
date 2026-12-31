// backend/src/orders/orders.controller.ts

import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  Headers,
  BadRequestException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiHeader,
  ApiQuery,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
import { OrdersService } from './orders.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { CreateOrderDto, UpdateOrderStatusDto, CancelOrderDto } from './dto';

@ApiTags('Orders')
@Controller('orders')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class OrdersController {
  constructor(private ordersService: OrdersService) {}

  // Patient - Get my orders (MUST be before :id route)
  @Get('my-orders')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Get patient orders' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}). The body stays a plain array, newest first; X-Total-Count and X-Next-Cursor response headers describe the rest.`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async getMyOrders(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.ordersService.findByPatient(req.user.sub, status, page),
    );
  }

  // Patient - counts by status, no rows (MUST be before :id route)
  @Get('summary')
  @Roles(Role.PATIENT)
  @ApiOperation({
    summary: 'Count the signed-in patient orders by status (no rows, no PII)',
  })
  async getMyOrdersSummary(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'private, no-store');
    return this.ordersService.summaryForPatient(req.user.sub);
  }

  // Pharmacy - Get pharmacy orders (MUST be before :id route)
  @Get('pharmacy-orders')
  @Roles(
    Role.PHARMACY,
    Role.BRANCH_MANAGER,
    Role.PHARMACIST,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiOperation({ summary: 'Get pharmacy orders' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}). The body stays a plain array, newest first; X-Total-Count and X-Next-Cursor response headers describe the rest.`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async getPharmacyOrders(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.ordersService.findByPharmacy(req.user.sub, status, page),
    );
  }

  // Delivery quote: single source of truth for the flat delivery fee so the
  // frontend never hardcodes it. MUST be before :id route.
  @Get('quote')
  @ApiOperation({ summary: 'Get delivery fee quote for a fulfilment type' })
  getQuote(@Query('type') type?: string) {
    return this.ordersService.getQuote(type);
  }

  // Get order by ID
  @Get(':id')
  @ApiOperation({ summary: 'Get order by ID' })
  getOrderById(@Param('id') id: string, @Req() req: any) {
    return this.ordersService.findById(id, req.user.sub);
  }

  // Patient or POS staff - Create order
  @Post()
  @Roles(
    Role.PATIENT,
    Role.PHARMACIST,
    Role.CASHIER,
    Role.NURSE,
    Role.BRANCH_MANAGER,
  )
  @ApiOperation({
    summary:
      'Create order (Patient self-service or POS staff on behalf of patient)',
  })
  @ApiHeader({
    name: 'idempotency-key',
    required: false,
    description:
      'Optional UUID. A repeat with the same key by the same user within 24h returns the original order instead of creating another; the same key with a different body returns 422.',
    schema: { type: 'string', format: 'uuid' },
  })
  create(
    @Req() req: any,
    @Body() dto: CreateOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    if (idempotencyKey !== undefined && !isUUID(idempotencyKey)) {
      throw new BadRequestException('Idempotency-Key must be a UUID');
    }
    return this.ordersService.create(req.user.sub, dto, idempotencyKey);
  }

  // Pharmacy - Update order status
  @Patch(':id/status')
  @Roles(
    Role.PHARMACY,
    Role.BRANCH_MANAGER,
    Role.PHARMACIST,
    Role.CASHIER,
    Role.NURSE,
  )
  @ApiOperation({ summary: 'Update order status (Pharmacy)' })
  updateStatus(
    @Param('id') id: string,
    @Req() req: any,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateStatus(id, req.user.sub, dto);
  }

  // Patient - Cancel order
  @Patch(':id/cancel')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Cancel order (Patient)' })
  cancelOrder(
    @Param('id') id: string,
    @Req() req: any,
    @Body() dto: CancelOrderDto,
  ) {
    return this.ordersService.cancel(id, req.user.sub, dto);
  }
}
