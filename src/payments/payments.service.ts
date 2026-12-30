// backend/src/payments/payments.service.ts

import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertProviderTxMatches,
  toMinorUnits,
} from './provider-verification.util';
import { FlutterwaveService } from './flutterwave.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from '../orders/orders.service';
import {
  InitiatePaymentDto,
  VerifyPaymentDto,
  MobileMoneyPaymentDto,
  CheckoutDto,
  RecordPaymentDto,
} from './dto';
import { MtnCallbackDto } from './dto/mtn-callback.dto';
import {
  HospitalPaymentWebhookDto,
  HospitalPaymentWebhookStatus,
} from './dto/hospital-payment-webhook.dto';
import { CreateOrderDto } from '../orders/dto';
import { splitInsuredAmount } from '../common/utils/insurance-coverage.util';
import {
  Prisma,
  PaymentStatus,
  HospitalBillingStatus,
  InvoiceStatus,
  ClaimStatus,
} from '@prisma/client';
import { isPatientShareSettled } from '../common/utils/hospital-settlement.util';
import { CreateCheckoutSessionDto, MockWebhookDto } from './dto/payments.dto';
import { obsMetrics } from '../observability/metrics';
import { PUBLIC_PHARMACY_SELECT } from '../common/constants/public-selects';
import { assertOnlinePaymentAllowed } from './online-payments';
import { reportSilentFailure } from '../observability/silent-failure';

/** True only for real production: staging runs NODE_ENV=production with APP_ENV=staging. */
export function isRealProduction(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const appEnv = (env.APP_ENV || '').trim().toLowerCase();
  if (appEnv) return appEnv === 'production';
  return (env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private prisma: PrismaService,
    private flutterwaveService: FlutterwaveService,
    private notificationsService: NotificationsService,
    private ordersService: OrdersService,
  ) {}

  // ========================================
  // INITIATE PAYMENT
  // ========================================

  async initiatePayment(dto: InitiatePaymentDto, callerUserId?: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        patient: {
          include: {
            user: true,
          },
        },
      },
    });

    // A patient can only pay their own order; out-of-scope == missing.
    if (!order || (callerUserId && order.patient.userId !== callerUserId)) {
      throw new NotFoundException('Order not found');
    }

    if (order.paymentStatus === 'COMPLETED') {
      throw new BadRequestException('Order already paid');
    }

    // After finding the order, add:
    if (order.status === 'CANCELLED') {
      throw new BadRequestException('Cannot pay for cancelled order');
    }

    // Kill switch: no payment row and no provider call for an online method.
    assertOnlinePaymentAllowed(order.paymentMethod);

    const existingPayment = await this.prisma.payment.findUnique({
      where: { orderId: order.id },
    });

    if (existingPayment && existingPayment.status === 'COMPLETED') {
      throw new BadRequestException(
        'A completed payment already exists for this order',
      );
    }

    // Daybreak C3: random, server-generated provider reference, persisted
    // before any charge so a provider transaction can only settle this payment.
    const txRef = `EVZ-${order.orderNumber}-${randomUUID()}`;

    // Create payment record
    const payment = await this.prisma.payment.create({
      data: {
        orderId: order.id,
        txRef,
        amount: order.patientPayment,
        paymentMethod: order.paymentMethod,
        status: 'PENDING',
        insuranceProvider: dto.insuranceProvider,
        insurancePolicyNumber: dto.insurancePolicyNumber,
        insuranceCoverage: order.insuranceCoverage,
        insuranceVerified: dto.insuranceVerified || false,
      },
    });

    obsMetrics.paymentInitiated();

    // Initialize payment based on method
    let paymentResponse;

    switch (order.paymentMethod) {
      case 'MTN_MOMO':
      case 'AIRTEL_MONEY':
        if (!dto.phoneNumber) {
          throw new BadRequestException(
            'Phone number is required for mobile money payments',
          );
        }
        paymentResponse = await this.flutterwaveService.chargeMobileMoney({
          orderId: order.orderNumber,
          txRef,
          amount: order.patientPayment,
          phoneNumber: dto.phoneNumber,
          provider: order.paymentMethod === 'MTN_MOMO' ? 'MTN' : 'AIRTEL',
          customerEmail: order.patient.user.email,
          customerName: `${order.patient.firstName} ${order.patient.lastName}`,
        });
        break;

      case 'CARD':
        paymentResponse = await this.flutterwaveService.initializePayment({
          orderId: order.orderNumber,
          txRef,
          amount: order.patientPayment,
          customerEmail: order.patient.user.email,
          customerName: `${order.patient.firstName} ${order.patient.lastName}`,
          customerPhone: order.patient.phone,
          paymentMethod: 'CARD',
        });
        break;

      case 'INSURANCE':
        // Insurance payment - already calculated
        paymentResponse = {
          status: 'success',
          message: 'Insurance coverage applied',
        };
        break;
      case 'CASH':
        // Cash payment is collected in person.
        paymentResponse = {
          status: 'pending',
          message:
            'Cash payment selected. Please pay in person at pickup or delivery.',
        };
        break;
    }

    // Update payment with response
    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        flutterwaveRef: paymentResponse.data?.flw_ref,
        paymentResponse: paymentResponse,
      },
    });

    return {
      paymentId: payment.id,
      ...paymentResponse,
    };
  }

  // ========================================
  // VERIFY PAYMENT
  // ========================================

  /**
   * Daybreak C3: the one place a provider transaction is allowed to settle a
   * local payment. Used by direct verify, manual verify and OTP.
   *
   * 1. every provider field must match the local payment (tx_ref, amount in
   *    minor units, currency, payer) -- missing fields reject;
   * 2. the provider transaction id must not have settled another payment;
   * 3. PENDING/FAILED -> COMPLETED is one conditional write, so a replay or a
   *    concurrent call cannot settle (or fulfil the order) twice.
   *
   * Returns true only for the caller that actually performed the transition.
   */
  private async settleFromProvider(
    payment: {
      id: string;
      txRef: string | null;
      amount: any;
      order: { patient: { user: { email: string } | null } };
    },
    transactionId: string,
    verification: any,
  ): Promise<boolean> {
    assertProviderTxMatches(
      {
        txRef: payment.txRef,
        amount: Number(payment.amount),
        currency: 'RWF',
        payerEmail: payment.order.patient.user?.email,
      },
      verification,
      { paymentId: payment.id },
    );

    const reused = await this.prisma.payment.findFirst({
      where: { transactionId, id: { not: payment.id } },
      select: { id: true },
    });
    if (reused) {
      throw new BadRequestException(
        'Provider transaction does not match this payment',
      );
    }

    try {
      const { count } = await this.prisma.payment.updateMany({
        where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } },
        data: {
          status: 'COMPLETED',
          transactionId,
          paymentResponse: verification,
        },
      });
      return count === 1;
    } catch (e: any) {
      if (e?.code === 'P2002') {
        // transactionId is unique: lost a race with another payment.
        throw new BadRequestException(
          'Provider transaction does not match this payment',
        );
      }
      throw e;
    }
  }

  private mockEchoFor(payment: {
    txRef: string | null;
    amount: any;
    order: { patient: { user: { email: string } | null } };
  }) {
    return {
      tx_ref: payment.txRef,
      amount: Number(payment.amount),
      currency: 'RWF',
      email: payment.order.patient.user?.email,
    };
  }

  private async notifyPaymentSettled(payment: any) {
    await this.notificationsService.create({
      patientId: payment.order.patientId,
      orderId: payment.orderId,
      type: 'ORDER_PLACED',
      title: 'Payment Successful',
      message: `Payment of ${payment.amount} RWF completed for order #${payment.order.orderNumber}`,
    });

    await this.notificationsService.create({
      pharmacyId: payment.order.pharmacyId,
      branchId: payment.order.branchId,
      orderId: payment.orderId,
      type: 'ORDER_PLACED',
      title: 'Payment Received',
      message: `Payment received for order #${payment.order.orderNumber}`,
    });
  }

  async verifyPayment(dto: VerifyPaymentDto, callerUserId?: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: dto.paymentId },
      include: {
        order: {
          include: {
            patient: { include: { user: true } },
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
          },
        },
      },
    });

    // A patient can only verify their own payment; out-of-scope == missing.
    if (
      !payment ||
      (callerUserId && payment.order.patient.userId !== callerUserId)
    ) {
      throw new NotFoundException('Payment not found');
    }

    if (payment.paymentMethod === 'CASH') {
      throw new BadRequestException(
        'Cash payments are verified manually and cannot be verified through the payment provider',
      );
    }

    if (payment.status === 'COMPLETED') {
      return { success: true, message: 'Payment already verified' };
    }

    // Verify with Flutterwave
    const verification = await this.flutterwaveService.verifyPayment(
      dto.transactionId,
      this.mockEchoFor(payment),
    );

    if (verification?.data?.status === 'successful') {
      const settled = await this.settleFromProvider(
        payment,
        dto.transactionId,
        verification,
      );

      if (settled) {
        // Trigger stock reduction & order status update (exactly once)
        await this.ordersService.handlePaymentSuccess(payment.orderId);
        await this.notifyPaymentSettled(payment);
      }

      return { success: true, message: 'Payment verified successfully' };
    } else {
      // Only a still-open payment can be failed; never overwrite COMPLETED.
      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: {
          status: 'FAILED',
          paymentResponse: verification,
        },
      });

      obsMetrics.paymentSettled('failed');
      throw new BadRequestException('Payment verification failed');
    }
  }

  // ========================================
  // PROCESS MTN WEBHOOK (DIRECT)
  // ========================================

  async processMtnPayment(data: MtnCallbackDto) {
    // 1. Find the order based on the externalId sent by MTN
    const order = await this.prisma.order.findUnique({
      where: { id: data.externalId },
      include: { patient: true, payment: true },
    });

    if (!order || !order.payment) {
      throw new NotFoundException('Order not found');
    }
    const payment = order.payment;

    // --- IDEMPOTENCY CHECK ---
    // Already settled: acknowledge without re-running side effects.
    if (order.paymentStatus === 'COMPLETED' || payment.status === 'COMPLETED') {
      return { status: 'success', message: 'Order already processed' };
    }

    if (data.status !== 'SUCCESSFUL') {
      // Handle Failure (FAILED, REJECTED, or TIMEOUT). Only an open payment
      // can be failed; a COMPLETED row is never overwritten.
      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: { status: 'FAILED' },
      });
      obsMetrics.paymentSettled('failed');
      return { status: 'failed', message: 'Order marked as FAILED' };
    }

    // --- FINANCIAL INTEGRITY CHECK ---
    // Compare to what THIS payment was created for (patientPayment, i.e. after
    // insurance), exactly, in integer minor units. Missing/invalid = mismatch.
    const received = toMinorUnits(data.amount);
    const expected = toMinorUnits(payment.amount);
    if (received === null || expected === null || received !== expected) {
      this.logger.error(
        `SECURITY ALERT: amount mismatch on MTN callback for payment ${payment.id}`,
      );
      reportSilentFailure('webhook', 'mtn-amount-mismatch', 'AmountMismatch');
      return { status: 'failed', message: 'Amount mismatch' };
    }
    if (data.currency !== 'RWF') {
      return { status: 'failed', message: 'Invalid currency' };
    }

    // Single conditional transition: replays and concurrent callbacks settle
    // (and fulfil) once.
    let count: number;
    try {
      ({ count } = await this.prisma.payment.updateMany({
        where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } },
        data: {
          status: 'COMPLETED',
          transactionId: data.financialTransactionId,
        },
      }));
    } catch (e: any) {
      if (e?.code === 'P2002') {
        return { status: 'failed', message: 'Transaction already used' };
      }
      throw e;
    }
    if (count !== 1) {
      return { status: 'success', message: 'Order already processed' };
    }

    // Update Order status and handle stock
    await this.ordersService.handlePaymentSuccess(order.id);

    // Notify the patient
    await this.notificationsService.create({
      patientId: order.patientId,
      orderId: order.id,
      type: 'ORDER_PLACED',
      title: 'Payment Received',
      message: `Your payment of ${data.amount} ${data.currency} was successful!`,
    });

    obsMetrics.paymentSettled('success');
    return { status: 'success', message: 'Order marked as PAID' };
  }

  // ========================================
  // VALIDATE MOBILE MONEY OTP

  /**
   * The pharmacy/branch scope of a staff caller: the pharmacy owner sees the whole
   * pharmacy, a branch manager or staff member only their branch. null = no scope
   * (the caller is not pharmacy staff).
   */
  private async resolveStaffScope(
    userId: string,
  ): Promise<{ pharmacyId: string; branchId?: string } | null> {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (pharmacy) return { pharmacyId: pharmacy.id };
    const managed = await this.prisma.branch.findFirst({
      where: { managerId: userId },
      select: { id: true, pharmacyId: true },
    });
    if (managed)
      return { pharmacyId: managed.pharmacyId, branchId: managed.id };
    const staff = await this.prisma.staff.findUnique({
      where: { userId },
      select: { branch: { select: { id: true, pharmacyId: true } } },
    });
    if (staff?.branch) {
      return { pharmacyId: staff.branch.pharmacyId, branchId: staff.branch.id };
    }
    return null;
  }

  /** Out-of-scope orders are reported as missing (404), never as forbidden. */
  private async assertOrderInStaffScope(
    order: { pharmacyId: string; branchId: string | null },
    user: { sub?: string; role?: string },
  ) {
    if (user?.role === 'SUPER_ADMIN') return;
    const scope = user?.sub ? await this.resolveStaffScope(user.sub) : null;
    const inScope =
      !!scope &&
      order.pharmacyId === scope.pharmacyId &&
      (!scope.branchId || order.branchId === scope.branchId);
    if (!inScope) {
      throw new NotFoundException('Payment not found for this order');
    }
  }

  /** Read-only status of an order's payment (GET /payments/verify/:orderId). */
  async getPaymentStatusByOrderId(orderId: string, user: any) {
    const payment = await this.prisma.payment.findUnique({
      where: { orderId },
      select: {
        id: true,
        status: true,
        order: { select: { pharmacyId: true, branchId: true } },
      },
    });
    if (!payment) {
      throw new NotFoundException('Payment not found for this order');
    }
    await this.assertOrderInStaffScope(payment.order, user);
    const completed = payment.status === 'COMPLETED';
    return {
      success: completed,
      status: payment.status,
      message: completed
        ? 'Payment is already COMPLETED'
        : `Payment is ${payment.status}. Use POST /payments/verify/${orderId} to re-check with the provider.`,
    };
  }

  /** Re-checks with the provider and settles (POST /payments/verify/:orderId). */
  async manualVerifyByOrderId(orderId: string, user: any) {
    // 1. Find the payment associated with this order
    const payment = await this.prisma.payment.findUnique({
      where: { orderId: orderId },
      include: {
        order: {
          include: {
            patient: { include: { user: true } },
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
          },
        },
      },
    });

    // 2. Make sure the payment exists
    if (!payment) {
      throw new NotFoundException('Payment not found for this order');
    }

    // The order must belong to the caller's pharmacy/branch.
    await this.assertOrderInStaffScope(payment.order, user);

    // 3. Prevent verifying a payment that is already complete
    if (payment.status === 'COMPLETED') {
      return { success: true, message: 'Payment is already COMPLETED' };
    }

    // 4. Find the transaction ID.
    const txIdToVerify =
      payment.transactionId || (payment.paymentResponse as any)?.data?.id;

    if (payment.order.paymentMethod === 'CASH') {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'COMPLETED',
        },
      });

      await this.ordersService.handlePaymentSuccess(payment.orderId);
      return {
        success: true,
        message:
          'Cash payment manually confirmed and order updated successfully!',
      };
    }

    if (!txIdToVerify) {
      throw new BadRequestException(
        'No transaction ID found to verify against the Payment Provider',
      );
    }

    // 5. Ask Flutterwave for the real-world status. Only the provider call is
    // wrapped: a binding failure must surface as such, not as "unreachable".
    let verification: any;
    try {
      verification = await this.flutterwaveService.verifyPayment(
        txIdToVerify.toString(),
        this.mockEchoFor(payment),
      );
    } catch (error) {
      reportSilentFailure('payment', 'verify-provider', error);
      throw new BadRequestException(
        'Failed to reach payment provider. It may still be processing.',
      );
    }

    if (verification?.data?.status === 'successful') {
      // 6. Same binding + single conditional transition as every other path
      const settled = await this.settleFromProvider(
        payment,
        txIdToVerify.toString(),
        verification,
      );

      // 7. Force Database Sync (once)
      if (settled) {
        await this.ordersService.handlePaymentSuccess(payment.orderId);
      }

      return {
        success: true,
        message: 'Payment manually verified and Order updated successfully!',
      };
    }

    return {
      success: false,
      message: `Payment is not successful yet. Current status from provider: ${verification?.data?.status || 'Unknown'}`,
    };
  }

  async validateOTP(paymentId: string, otp: string, callerUserId?: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        order: {
          include: {
            patient: { include: { user: true } },
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
          },
        },
      },
    });

    if (
      !payment ||
      !payment.flutterwaveRef ||
      (callerUserId && payment.order.patient.userId !== callerUserId)
    ) {
      throw new NotFoundException('Payment not found');
    }

    const validation = await this.flutterwaveService.validateMobileMoneyOTP({
      otp,
      flw_ref: payment.flutterwaveRef,
    });

    if (validation.data.status === 'successful') {
      // The OTP response alone is not proof of settlement of THIS payment.
      // Re-verify the provider transaction and bind it like every other path.
      const providerTxId = validation.data.id;
      if (!providerTxId) {
        throw new BadRequestException(
          'Provider transaction does not match this payment',
        );
      }
      const verification = await this.flutterwaveService.verifyPayment(
        String(providerTxId),
        this.mockEchoFor(payment),
      );
      const settled = await this.settleFromProvider(
        payment,
        String(providerTxId),
        verification,
      );

      if (settled) {
        // stock reduction & order status update (exactly once)
        await this.ordersService.handlePaymentSuccess(payment.orderId);
        await this.notifyPaymentSettled(payment);
      }

      return { success: true, message: 'OTP validated successfully' };
    } else {
      throw new BadRequestException('Invalid OTP');
    }
  }

  // PROCESS REFUND
  // NOTE: dead code (no caller). Left as is; it is a refund of an earlier payment, not an initiation,
  // so it is deliberately not behind ONLINE_PAYMENTS_ENABLED.

  async processRefund(orderId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { orderId },
      include: {
        order: true,
      },
    });

    if (!payment || !payment.transactionId) {
      throw new NotFoundException('Payment not found or not completed');
    }

    if (payment.status === 'REFUNDED') {
      throw new BadRequestException('Payment already refunded');
    }

    // Process refund via Flutterwave
    const refund = await this.flutterwaveService.refund(payment.transactionId);

    if (refund.status === 'success') {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'REFUNDED',
        },
      });

      await this.prisma.order.update({
        where: { id: orderId },
        data: {
          paymentStatus: 'REFUNDED',
        },
      });

      return { success: true, message: 'Refund processed successfully' };
    } else {
      throw new BadRequestException('Refund failed');
    }
  }

  async getRecentSuccessfulPayments(user: { sub?: string; role?: string }) {
    let orderWhere: Prisma.OrderWhereInput = {};
    if (user?.role !== 'SUPER_ADMIN') {
      const scope = user?.sub ? await this.resolveStaffScope(user.sub) : null;
      if (!scope) {
        throw new ForbiddenException('Staff record not found');
      }
      orderWhere = {
        pharmacyId: scope.pharmacyId,
        ...(scope.branchId ? { branchId: scope.branchId } : {}),
      };
    }
    return this.prisma.payment.findMany({
      where: { status: 'COMPLETED', order: orderWhere },
      orderBy: {
        createdAt: 'desc',
      },
      take: 50,
      select: {
        id: true,
        orderId: true,
        amount: true,
        paymentMethod: true,
        status: true,
        createdAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            total: true,
            patientPayment: true,
            createdAt: true,
            patient: { select: { firstName: true, lastName: true } },
          },
        },
      },
    });
  }

  async getReceipt(paymentId: string, staffUserId: string) {
    // 1. Fetch the payment and include the linked order
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        order: true,
      },
    });

    // Task 3: Return 404 if payment doesn't exist
    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    // 2. Fetch the staff member's profile to get their branchId
    const staff = await this.prisma.staff.findUnique({
      where: { userId: staffUserId },
    });

    if (!staff) {
      throw new ForbiddenException('Staff record not found');
    }

    // Task 4: Return 403 if the branch doesn't match
    if (payment.order.branchId !== staff.branchId) {
      throw new ForbiddenException(
        'You do not have permission to view receipts for this branch',
      );
    }

    // 3. Return the data (using any to handle the new receiptNumber field)
    return {
      receiptNumber: (payment as any).receiptNumber,
      orderId: payment.orderId,
      totalAmount: payment.order.total,
      paymentStatus: payment.status,
    };
  }

  // CHECKOUT (Create order + initiate payment in one step)

  async checkout(userId: string, dto: CheckoutDto) {
    // Kill switch first, so no order is created for a payment that cannot start.
    assertOnlinePaymentAllowed(dto.paymentMethod);
    if (
      (dto.paymentMethod === 'MTN_MOMO' ||
        dto.paymentMethod === 'AIRTEL_MONEY') &&
      !dto.phoneNumber
    ) {
      throw new BadRequestException(
        'Phone number is required for mobile money payments',
      );
    }

    const createOrderDto: CreateOrderDto = {
      pharmacyId: dto.pharmacyId,
      branchId: dto.branchId,
      type: dto.type,
      items: dto.items,
      deliveryAddress: dto.deliveryAddress,
      prescriptionId: dto.prescriptionId,
      paymentMethod: dto.paymentMethod,
      insuranceProvider: dto.insuranceProvider,
      insurancePolicyNumber: dto.insurancePolicyNumber,
    };

    const order = await this.ordersService.create(userId, createOrderDto);

    const initiatePaymentDto: InitiatePaymentDto = {
      orderId: order.id,
      phoneNumber: dto.phoneNumber,
      insuranceProvider: dto.insuranceProvider,
      insurancePolicyNumber: dto.insurancePolicyNumber,
    };

    const paymentResult = await this.initiatePayment(
      initiatePaymentDto,
      userId,
    );

    return {
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        total: order.total,
        patientPayment: order.patientPayment,
      },
      payment: paymentResult,
    };
  }

  async recordPayment(staffUserId: string, dto: RecordPaymentDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        branch: true,
        patient: {
          include: { user: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.status === 'CANCELLED') {
      throw new BadRequestException(
        'Cannot record payment for a cancelled order',
      );
    }

    if (order.paymentStatus === 'COMPLETED') {
      throw new BadRequestException('Order has already been paid');
    }

    if (dto.amountReceived < order.patientPayment) {
      throw new BadRequestException(
        'Amount received must be equal to or greater than the patient payment amount',
      );
    }

    if (dto.paymentMethod === 'INSURANCE') {
      if (!dto.insuranceProvider || !dto.insurancePolicyNumber) {
        throw new BadRequestException(
          'Insurance provider and policy number are required for insurance payments',
        );
      }
    }

    if (
      (dto.paymentMethod === 'MTN_MOMO' ||
        dto.paymentMethod === 'AIRTEL_MONEY') &&
      !dto.phoneNumber
    ) {
      throw new BadRequestException(
        'Phone number is required for mobile money payments',
      );
    }

    const branch = await this.resolveBranchForStaff(staffUserId);
    if (!branch || branch.id !== order.branchId) {
      throw new BadRequestException(
        "Order does not belong to the authenticated staff member's branch",
      );
    }

    const receiptNumber = this.generateReceiptNumber(branch.id);

    const existingPayment = await this.prisma.payment.findUnique({
      where: { orderId: order.id },
    });

    if (existingPayment && existingPayment.status === 'COMPLETED') {
      throw new BadRequestException('Order payment has already been completed');
    }

    await this.prisma.$transaction(
      async (tx) => {
        if (existingPayment) {
          if (existingPayment.status === 'COMPLETED') {
            throw new BadRequestException(
              'Order payment has already been completed',
            );
          }

          await tx.payment.update({
            where: { id: existingPayment.id },
            data: {
              amount: order.patientPayment,
              paymentMethod: dto.paymentMethod,
              status: 'COMPLETED',
              transactionId: dto.reference || existingPayment.transactionId,
              receiptNumber,
              insuranceProvider: dto.insuranceProvider,
              insurancePolicyNumber: dto.insurancePolicyNumber,
              insuranceCoverage: order.insuranceCoverage,
              insuranceVerified: dto.paymentMethod === 'INSURANCE',
              paymentResponse: {
                recordedBy: staffUserId,
                amountReceived: dto.amountReceived,
                paymentMethod: dto.paymentMethod,
                reference: dto.reference || null,
              },
            },
          });
        } else {
          await tx.payment.create({
            data: {
              orderId: order.id,
              amount: order.patientPayment,
              paymentMethod: dto.paymentMethod,
              status: 'COMPLETED',
              transactionId: dto.reference,
              receiptNumber,
              insuranceProvider: dto.insuranceProvider,
              insurancePolicyNumber: dto.insurancePolicyNumber,
              insuranceCoverage: order.insuranceCoverage,
              insuranceVerified: dto.paymentMethod === 'INSURANCE',
              paymentResponse: {
                recordedBy: staffUserId,
                amountReceived: dto.amountReceived,
                paymentMethod: dto.paymentMethod,
                reference: dto.reference || null,
              },
            },
          });
        }

        await tx.order.update({
          where: { id: order.id },
          data: {
            paymentStatus: 'COMPLETED',
            paymentMethod: dto.paymentMethod,
          },
        });
      },
      {
        timeout: 20000,
      },
    );

    await this.ordersService.handlePaymentSuccess(order.id);

    return {
      success: true,
      message: 'Payment recorded successfully',
      receiptNumber,
    };
  }

  // ========================================
  // HOSPITAL PAYMENT WEBHOOK (MOCK)
  // ========================================

  async processHospitalPaymentWebhook(dto: HospitalPaymentWebhookDto) {
    let result: { status: string; message?: string; invoiceId?: string };
    try {
      result = await this.runHospitalPaymentWebhook(dto);
    } catch (e: any) {
      // A concurrent delivery of the same provider reference won the insert.
      if (e?.code === 'P2002') {
        return { status: 'failed', message: 'Transaction already used' };
      }
      throw e;
    }
    // Counted after the transaction commits; a replay on an already paid invoice is not a new settlement.
    if (
      result.status === 'success' &&
      result.message !== 'Invoice already paid' &&
      result.message !== 'Event already processed'
    ) {
      obsMetrics.paymentSettled('success');
    } else if (result.status === 'failed') {
      obsMetrics.paymentSettled('failed');
    }
    return result;
  }

  private async runHospitalPaymentWebhook(dto: HospitalPaymentWebhookDto) {
    return this.prisma.$transaction(
      async (tx) => {
        const invoice = await tx.hospitalInvoice.findUnique({
          where: { id: dto.invoiceId },
          include: {
            insuranceClaim: { select: { status: true } },
            patient: { select: { insuranceCoverage: true } },
          },
        });

        if (!invoice) {
          throw new NotFoundException(`Invoice ${dto.invoiceId} not found`);
        }

        // Replay of an event we already accepted: acknowledge, change nothing.
        const seen = await tx.webhookEvent.findUnique({
          where: {
            provider_eventRef: {
              provider: 'HOSPITAL',
              eventRef: dto.transactionRef,
            },
          },
        });
        if (seen) {
          return seen.subjectId === dto.invoiceId
            ? { status: 'success', message: 'Event already processed' }
            : { status: 'failed', message: 'Transaction already used' };
        }

        if (invoice.paymentStatus === 'PAID') {
          return { status: 'success', message: 'Invoice already paid' };
        }

        if (dto.status !== HospitalPaymentWebhookStatus.SUCCESSFUL) {
          return { status: 'failed', message: 'Payment not successful' };
        }

        // The paid amount must equal what this invoice asks the payer for (the
        // patient's share when insured), in integer minor units, and the
        // currency must be the platform currency. Nothing changes otherwise.
        const total = Number(invoice.totalAmount);
        const due = invoice.insuranceCovered
          ? splitInsuredAmount(total, invoice.patient?.insuranceCoverage)
              .patientShare
          : total;
        const received = toMinorUnits(dto.amount);
        const expected = toMinorUnits(Math.round(due * 100) / 100);
        if (received === null || expected === null || received !== expected) {
          this.logger.error(
            `SECURITY ALERT: amount mismatch on hospital payment callback for invoice ${invoice.id}`,
          );
          reportSilentFailure('webhook', 'hospital-amount-mismatch', 'AmountMismatch');
          return { status: 'failed', message: 'Amount mismatch' };
        }
        if (dto.currency !== 'RWF') {
          return { status: 'failed', message: 'Invalid currency' };
        }

        await tx.webhookEvent.create({
          data: {
            provider: 'HOSPITAL',
            eventRef: dto.transactionRef,
            subjectId: invoice.id,
          },
        });

        // The payment settles the patient's share. An insured invoice is only
        // fully PAID once the insurer's claim is PAID too; until then it waits
        // as INSURANCE_PENDING and the mirror core invoice is PARTIAL.
        const insurerPaid =
          !invoice.insuranceCovered ||
          invoice.insuranceClaim?.status === ClaimStatus.PAID;

        await tx.hospitalInvoice.update({
          where: { id: dto.invoiceId },
          data: {
            paymentStatus: insurerPaid ? 'PAID' : 'INSURANCE_PENDING',
          },
        });

        if (invoice.appointmentId) {
          await tx.invoice.updateMany({
            where: { appointmentId: invoice.appointmentId },
            data: { status: insurerPaid ? 'PAID' : 'PARTIAL' },
          });
        }

        return {
          status: 'success',
          message: insurerPaid
            ? 'Invoice transitioned to PAID'
            : 'Patient share settled; waiting for the insurer',
          invoiceId: dto.invoiceId,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /**
   * Generates a pending mock checkout session and locks out duplicate attempts
   */
  async createCheckoutSession(
    dto: CreateCheckoutSessionDto,
    actor: { userId: string; role: string },
  ) {
    assertOnlinePaymentAllowed(dto.method);
    return await this.prisma.$transaction(async (tx) => {
      const hospitalInvoice = await tx.hospitalInvoice.findUnique({
        where: { id: dto.invoiceId },
        include: {
          items: true,
          patient: {
            select: { id: true, userId: true, insuranceCoverage: true },
          },
        },
      });

      if (!hospitalInvoice) {
        throw new NotFoundException(
          `Hospital invoice with ID ${dto.invoiceId} not found`,
        );
      }

      await this.assertCanPayHospitalInvoice(tx, hospitalInvoice, actor);

      if (hospitalInvoice.paymentStatus === HospitalBillingStatus.PAID) {
        throw new BadRequestException(
          'This invoice has already been fully paid',
        );
      }

      if (!hospitalInvoice.appointmentId) {
        throw new BadRequestException(
          'Checkout sessions are only available for consultation invoices',
        );
      }

      // The patient can only be asked for their own share of the invoice.
      const total = Number(hospitalInvoice.totalAmount);
      const expectedAmount = hospitalInvoice.insuranceCovered
        ? splitInsuredAmount(total, hospitalInvoice.patient.insuranceCoverage)
            .patientShare
        : total;
      if (Math.abs(dto.amount - expectedAmount) > 0.01) {
        throw new BadRequestException(
          `Amount must equal the outstanding patient balance of ${expectedAmount}`,
        );
      }

      // Hospital consult invoices are created as HospitalInvoice only; the
      // payment ledger (HospitalPayment) is keyed to the core Invoice. Create
      // the mirror on first checkout (unique per appointment, so idempotent).
      let coreInvoice = await tx.invoice.findFirst({
        where: { appointmentId: hospitalInvoice.appointmentId },
      });
      if (!coreInvoice) {
        coreInvoice = await tx.invoice.create({
          data: {
            hospitalId: hospitalInvoice.hospitalId,
            patientId: hospitalInvoice.patientId,
            appointmentId: hospitalInvoice.appointmentId,
            totalAmount: hospitalInvoice.totalAmount,
            status: InvoiceStatus.UNPAID,
            dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
            items: {
              create: hospitalInvoice.items.map((item) => ({
                description: item.description,
                quantity: item.quantity,
                unitPrice: item.unitCost,
                subtotal: item.subtotal,
              })),
            },
          },
        });
      }

      const existingPayment = await tx.hospitalPayment.findFirst({
        where: {
          invoiceId: coreInvoice.id,
          status: { in: [PaymentStatus.PENDING, PaymentStatus.COMPLETED] },
        },
      });

      if (existingPayment) {
        throw new ConflictException(
          'A checkout transaction is already active or completed for this invoice',
        );
      }

      const loggedPayment = await tx.hospitalPayment.create({
        data: {
          invoice: { connect: { id: coreInvoice.id } },
          patient: { connect: { id: hospitalInvoice.patientId } },
          amount: dto.amount,
          method: dto.method,
          status: PaymentStatus.PENDING,
          notes: `Sandbox session generated for phone number: ${dto.phoneNumber || 'N/A'}`,
        },
      });

      return {
        message: 'Mock checkout session initialized successfully',
        transactionReference: loggedPayment.id,
        amount: Number(loggedPayment.amount),
        method: loggedPayment.method,
        status: loggedPayment.status,
      };
    });
  }

  /**
   * Only the invoice's own patient, or staff/admin of the invoice's hospital,
   * may open a payment session on it.
   */
  private async assertCanPayHospitalInvoice(
    tx: Prisma.TransactionClient,
    invoice: { hospitalId: string; patient: { userId: string } },
    actor: { userId: string; role: string },
  ) {
    const deny = () => new ForbiddenException('You cannot pay this invoice');

    switch (actor.role) {
      case 'PATIENT':
        if (invoice.patient.userId !== actor.userId) throw deny();
        return;
      case 'SUPER_ADMIN':
        return;
      case 'HOSPITAL_ADMIN': {
        const hospital = await tx.hospital.findFirst({
          where: { userId: actor.userId },
          select: { id: true },
        });
        if (hospital?.id !== invoice.hospitalId) throw deny();
        return;
      }
      case 'RECEPTIONIST':
      case 'CASHIER': {
        const staff = await tx.hospitalStaff.findFirst({
          where: { userId: actor.userId },
          select: { hospitalId: true },
        });
        if (staff?.hospitalId !== invoice.hospitalId) throw deny();
        return;
      }
      default:
        throw deny();
    }
  }

  /**
   * Simulated sandbox webhook callback processing workflow
   */
  async handleMockWebhookCallback(dto: MockWebhookDto) {
    if (isRealProduction()) {
      // The sandbox settlement route has no business in production.
      throw new NotFoundException('Not found');
    }
    const result = await this.runMockWebhookCallback(dto);
    obsMetrics.paymentSettled(dto.status === 'SUCCESS' ? 'success' : 'failed');
    return result;
  }

  private async runMockWebhookCallback(dto: MockWebhookDto) {
    return await this.prisma.$transaction(async (tx) => {
      const payment = await tx.hospitalPayment.findUnique({
        where: { id: dto.transactionReference },
      });

      if (!payment) {
        throw new NotFoundException(
          `Transaction record reference ${dto.transactionReference} not found`,
        );
      }

      if (payment.status !== PaymentStatus.PENDING) {
        throw new BadRequestException(
          'This payment transaction has already been completed or handled',
        );
      }

      const finalPaymentStatus =
        dto.status === 'SUCCESS'
          ? PaymentStatus.COMPLETED
          : PaymentStatus.FAILED;

      const updatedPayment = await tx.hospitalPayment.update({
        where: { id: payment.id },
        data: {
          status: finalPaymentStatus,
          paidAt: dto.status === 'SUCCESS' ? new Date() : null,
          notes: `Sandbox Webhook processed cleanly. Callback result: ${dto.status}`,
        },
      });

      if (dto.status === 'SUCCESS') {
        const associatedCoreInvoice = await tx.invoice.findUnique({
          where: { id: payment.invoiceId },
        });

        if (associatedCoreInvoice && associatedCoreInvoice.appointmentId) {
          const hospitalInvoice = await tx.hospitalInvoice.findUnique({
            where: { appointmentId: associatedCoreInvoice.appointmentId },
            include: {
              insuranceClaim: { select: { status: true } },
              patient: { select: { insuranceCoverage: true } },
            },
          });

          if (hospitalInvoice) {
            // Cash invoice: this payment settles everything. Insured invoice: it
            // settles only the patient's share; the invoice is PAID once the
            // insurer's claim is also PAID, otherwise it stays INSURANCE_PENDING
            // (or PARTIAL after a short-paid claim) and the core ledger row
            // records the patient part as PARTIAL.
            const patientSettled = await isPatientShareSettled(tx, {
              appointmentId: associatedCoreInvoice.appointmentId,
              totalAmount: hospitalInvoice.totalAmount,
              insuranceCovered: hospitalInvoice.insuranceCovered,
              patientCoverage: hospitalInvoice.patient.insuranceCoverage,
            });
            const insurerSettled =
              !hospitalInvoice.insuranceCovered ||
              hospitalInvoice.insuranceClaim?.status === ClaimStatus.PAID;
            const fullySettled = patientSettled && insurerSettled;

            if (fullySettled) {
              await tx.hospitalInvoice.update({
                where: { id: hospitalInvoice.id },
                data: { paymentStatus: HospitalBillingStatus.PAID },
              });
            }
            await tx.invoice.update({
              where: { id: associatedCoreInvoice.id },
              data: {
                status: fullySettled
                  ? InvoiceStatus.PAID
                  : InvoiceStatus.PARTIAL,
              },
            });
          }
        }
      }

      return {
        success: true,
        message: `Webhook transaction synchronization finalized as ${finalPaymentStatus}`,
        paymentId: updatedPayment.id,
      };
    });
  }

  private async resolveBranchForStaff(userId: string) {
    const branchManager = await this.prisma.branch.findUnique({
      where: { managerId: userId },
    });

    if (branchManager) {
      return branchManager;
    }

    const staff = await this.prisma.staff.findUnique({
      where: { userId },
      include: { branch: true },
    });

    return staff?.branch ?? null;
  }

  // Use timestamp + random suffix to avoid the read-then-write race condition
  // that occurred when two payments were recorded simultaneously (both could
  // read the same "latest" receipt number and produce duplicates).
  private generateReceiptNumber(branchId: string): string {
    const suffix = Math.floor(Math.random() * 0xffffff)
      .toString(16)
      .toUpperCase()
      .padStart(6, '0');
    return `RCP-${suffix}`;
  }
}
