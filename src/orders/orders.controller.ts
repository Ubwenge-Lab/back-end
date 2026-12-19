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
  Headers,
  BadRequestException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiHeader,
} from '@nestjs/swagger';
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
  getMyOrders(@Req() req: any, @Query('status') status?: string) {
    return this.ordersService.findByPatient(req.user.sub, status);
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
  getPharmacyOrders(@Req() req: any, @Query('status') status?: string) {
    return this.ordersService.findByPharmacy(req.user.sub, status);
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
  @ApiOperation({ summary: 'Create order (Patient self-service or POS staff on behalf of patient)' })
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
