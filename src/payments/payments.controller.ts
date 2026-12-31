// backend/src/payments/payments.controller.ts

import {
  Controller,
  Post,
  Body,
  UseGuards,
  Get,
  Param,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import { MtnCallbackDto } from './dto/mtn-callback.dto';
import { HospitalPaymentWebhookDto } from './dto/hospital-payment-webhook.dto';
import { Public } from '../auth/decorators/public.decorator';
import {
  WebhookAuthGuard,
  WebhookProvider,
} from '../prescriptions/guards/webhook-auth.guard';
import {
  InitiatePaymentDto,
  VerifyPaymentDto,
  MobileMoneyPaymentDto,
  CheckoutDto,
  RecordPaymentDto,
} from './dto';
import { CreateCheckoutSessionDto, MockWebhookDto } from './dto/payments.dto';

@ApiTags('Payments')
@Controller('payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class PaymentsController {
  constructor(private paymentsService: PaymentsService) {}

  @Post('initiate')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Initiate payment' })
  initiatePayment(@Body() dto: InitiatePaymentDto, @Req() req: any) {
    return this.paymentsService.initiatePayment(dto, req.user.sub);
  }

  @Post('verify')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Verify payment' })
  verifyPayment(@Body() dto: VerifyPaymentDto, @Req() req) {
    return this.paymentsService.verifyPayment(dto, req.user.sub);
  }

  @Post('validate-otp')
  @Roles(Role.PATIENT)
  @ApiOperation({ summary: 'Validate mobile money OTP' })
  validateOTP(@Body() dto: MobileMoneyPaymentDto, @Req() req) {
    return this.paymentsService.validateOTP(
      dto.paymentId,
      dto.otp,
      req.user.sub,
    );
  }

  // Read-only: reports the payment status of an order in the caller's pharmacy/branch.
  @Get('verify/:orderId')
  @Roles(Role.PHARMACIST, Role.CASHIER, Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Read the payment status of an order (no state change)',
  })
  paymentStatus(@Param('orderId') orderId: string, @Req() req) {
    return this.paymentsService.getPaymentStatusByOrderId(orderId, req.user);
  }

  // Re-checks with the provider (or confirms cash) and settles the order.
  @Post('verify/:orderId')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.PHARMACIST, Role.CASHIER, Role.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Verify an order payment with the provider and settle it',
  })
  manualVerify(@Param('orderId') orderId: string, @Req() req) {
    return this.paymentsService.manualVerifyByOrderId(orderId, req.user);
  }

  @Get('cashier/recent')
  @Roles(Role.CASHIER, Role.PHARMACIST, Role.SUPER_ADMIN)
  getRecentPayments(@Req() req) {
    return this.paymentsService.getRecentSuccessfulPayments(req.user);
  }

  // Daybreak C3: provider callbacks are public to JWT but must prove they come
  // from the provider (shared secret or HMAC; fails closed if unconfigured).
  @Public()
  @WebhookProvider('MTN')
  @UseGuards(WebhookAuthGuard)
  @Post('webhook/mtn')
  async handleMtnWebhook(@Body() data: MtnCallbackDto) {
    return this.paymentsService.processMtnPayment(data);
  }

  @Public()
  @WebhookProvider('HOSPITAL')
  @UseGuards(WebhookAuthGuard)
  @Post('webhook/hospital')
  @ApiOperation({ summary: 'Mock hospital invoice payment webhook' })
  async handleHospitalWebhook(@Body() data: HospitalPaymentWebhookDto) {
    return this.paymentsService.processHospitalPaymentWebhook(data);
  }

  @Get(':paymentId/receipt')
  @Roles(Role.CASHIER, Role.PHARMACIST, Role.BRANCH_MANAGER)
  @ApiOperation({ summary: 'Get payment receipt' })
  getReceipt(@Param('paymentId') paymentId: string, @Req() req: any) {
    // req.user.sub contains the authenticated User ID
    return this.paymentsService.getReceipt(paymentId, req.user.sub);
  }

  @Post('checkout')
  @Roles(Role.PATIENT)
  @ApiOperation({
    summary: 'Checkout — create order and initiate payment in one step',
  })
  checkout(@Req() req: any, @Body() dto: CheckoutDto) {
    return this.paymentsService.checkout(req.user.sub, dto);
  }

  @Post('checkout-session')
  @Roles(
    Role.PATIENT,
    Role.RECEPTIONIST,
    Role.CASHIER,
    Role.HOSPITAL_ADMIN,
    Role.SUPER_ADMIN,
  )
  @HttpCode(HttpStatus.CREATED)
  createSession(@Body() dto: CreateCheckoutSessionDto, @Req() req: any) {
    return this.paymentsService.createCheckoutSession(dto, {
      userId: req.user.sub,
      role: req.user.role,
    });
  }

  @Post('webhook/mock-callback')
  @Public()
  @WebhookProvider('MOCK')
  @UseGuards(WebhookAuthGuard)
  @HttpCode(HttpStatus.OK)
  handleCallback(@Body() dto: MockWebhookDto) {
    return this.paymentsService.handleMockWebhookCallback(dto);
  }

  @Post('record')
  @Roles(Role.CASHIER, Role.PHARMACIST, Role.BRANCH_MANAGER)
  @ApiOperation({
    summary: 'Record an in-person payment at the branch counter',
  })
  recordPayment(@Req() req: any, @Body() dto: RecordPaymentDto) {
    return this.paymentsService.recordPayment(req.user.sub, dto);
  }
}
