// backend/src/payments/flutterwave.service.ts

import {
  Injectable,
  BadRequestException,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { onlinePaymentsEnabled } from './online-payments';
import { reportSilentFailure } from '../observability/silent-failure';

@Injectable()
export class FlutterwaveService implements OnModuleInit {
  private readonly logger = new Logger(FlutterwaveService.name);
  private readonly baseUrl = 'https://api.flutterwave.com/v3';
  private readonly secretKey: string;
  private readonly publicKey: string;
  private readonly encryptionKey: string;

  constructor(
    private configService: ConfigService,
    private httpService: HttpService,
  ) {
    this.secretKey = this.configService.get('FLUTTERWAVE_SECRET_KEY')!;
    this.publicKey = this.configService.get('FLUTTERWAVE_PUBLIC_KEY')!;
    this.encryptionKey = this.configService.get('FLUTTERWAVE_ENCRYPTION_KEY')!;
  }

  onModuleInit() {
    // Cash-only deployments (ONLINE_PAYMENTS_ENABLED off) need no provider keys: stay silent.
    if (!onlinePaymentsEnabled()) return;
    this.verifyEnvKeys();
  }

  private verifyEnvKeys() {
    const keys = {
      secret: this.secretKey,
      public: this.publicKey,
      encryption: this.encryptionKey,
    };

    for (const [name, value] of Object.entries(keys)) {
      if (!value) {
        this.logger.error(
          `CRITICAL: ${name.toUpperCase()} key is missing from .env!`,
        );
      } else {
        // Log only the first few characters to be safe
        this.logger.log(
          `Verified: ${name.toUpperCase()} key is loaded (starts with: ${value.substring(0, 8)}...)`,
        );
      }
    }
  }

  // ========================================
  // INITIALIZE PAYMENT
  // ========================================

  async initializePayment(data: {
    orderId: string;
    /** Server-generated, stored on the Payment before the charge (Daybreak C3). */
    txRef: string;
    amount: number;
    customerEmail: string;
    customerName: string;
    customerPhone: string;
    paymentMethod: 'MTN_MOMO' | 'AIRTEL_MONEY' | 'CARD';
  }) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock payment initialized',
        data: {
          link: `${this.configService.get('FRONTEND_URL') || 'http://localhost:3000'}/patient/orders/${data.orderId}?mock_pay=true`,
        },
      };
    }

    const payload = {
      tx_ref: data.txRef,
      amount: data.amount,
      currency: 'RWF',
      redirect_url: `${this.configService.get('FRONTEND_URL')}/patient/orders/${data.orderId}`,
      customer: {
        email: data.customerEmail,
        name: data.customerName,
        phonenumber: data.customerPhone,
      },
      customizations: {
        title: 'E-Vuze Pharmacy',
        description: `Payment for Order #${data.orderId}`,
        logo: 'https://your-logo-url.com/logo.png',
      },
      payment_options: this.getPaymentOptions(data.paymentMethod),
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(`${this.baseUrl}/payments`, payload, {
          headers: {
            Authorization: `Bearer ${this.secretKey}`,
            'Content-Type': 'application/json',
          },
        }),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('init', error);
      throw new BadRequestException(
        `Payment initialization failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // VERIFY PAYMENT
  // ========================================

  async verifyPayment(
    transactionId: string,
    /**
     * Mock mode only (local dev, no real provider): echo the payment's own
     * expectations so the happy path stays testable. Ignored for real calls.
     */
    mockEcho?: {
      tx_ref?: string | null;
      amount?: number | string;
      currency?: string;
      email?: string | null;
    },
  ) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock payment verified successfully',
        data: {
          status: 'successful',
          id: Number(transactionId) || 123456,
          tx_ref: mockEcho?.tx_ref ?? `mock-tx-ref-${transactionId}`,
          flw_ref: `mock-flw-ref-${transactionId}`,
          amount: mockEcho?.amount ?? 1000,
          currency: mockEcho?.currency ?? 'RWF',
          customer: { email: mockEcho?.email },
        },
      };
    }

    try {
      const response = await firstValueFrom(
        this.httpService.get(
          `${this.baseUrl}/transactions/${transactionId}/verify`,
          {
            headers: {
              Authorization: `Bearer ${this.secretKey}`,
            },
          },
        ),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('verify', error);
      throw new BadRequestException(
        `Payment verification failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // MOBILE MONEY PAYMENT (MTN/Airtel)
  // ========================================

  async chargeMobileMoney(data: {
    orderId: string;
    /** Server-generated, stored on the Payment before the charge (Daybreak C3). */
    txRef: string;
    amount: number;
    phoneNumber: string;
    provider: 'MTN' | 'AIRTEL';
    customerEmail: string;
    customerName: string;
  }) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock charge initiated',
        meta: {
          authorization: {
            mode: 'otp',
          },
        },
        data: {
          flw_ref: `mock-flw-ref-${data.orderId}`,
        },
      };
    }

    const payload = {
      tx_ref: data.txRef,
      amount: data.amount,
      currency: 'RWF',
      email: data.customerEmail,
      phone_number: data.phoneNumber,
      fullname: data.customerName,
      network: data.provider === 'MTN' ? 'MTN' : 'AIRTEL',
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `${this.baseUrl}/charges?type=mobile_money_rwanda`,
          payload,
          {
            headers: {
              Authorization: `Bearer ${this.secretKey}`,
              'Content-Type': 'application/json',
            },
          },
        ),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('mobile-money-charge', error);
      throw new BadRequestException(
        `Mobile money charge failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // VALIDATE MOBILE MONEY OTP
  // ========================================

  async validateMobileMoneyOTP(data: { otp: string; flw_ref: string }) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock OTP validated successfully',
        data: {
          status: 'successful',
          id: `mock-tx-${data.flw_ref}`,
          tx_ref: data.flw_ref.replace('mock-flw-ref-', ''),
          flw_ref: data.flw_ref,
          amount: 1000,
          currency: 'RWF',
        },
      };
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `${this.baseUrl}/validate-charge`,
          {
            otp: data.otp,
            flw_ref: data.flw_ref,
          },
          {
            headers: {
              Authorization: `Bearer ${this.secretKey}`,
              'Content-Type': 'application/json',
            },
          },
        ),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('otp-validate', error);
      throw new BadRequestException(
        `OTP validation failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // CARD PAYMENT
  // ========================================

  async chargeCard(data: {
    orderId: string;
    amount: number;
    cardNumber: string;
    cvv: string;
    expiryMonth: string;
    expiryYear: string;
    customerEmail: string;
    customerName: string;
  }) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock card charge successful',
        data: {
          status: 'successful',
          id: 123456,
          tx_ref: `${data.orderId}-mock-card`,
          flw_ref: `mock-flw-ref-${data.orderId}`,
          amount: data.amount,
          currency: 'RWF',
        },
      };
    }

    const payload = {
      tx_ref: `${data.orderId}-${Date.now()}`,
      amount: data.amount,
      currency: 'RWF',
      email: data.customerEmail,
      fullname: data.customerName,
      card_number: data.cardNumber,
      cvv: data.cvv,
      expiry_month: data.expiryMonth,
      expiry_year: data.expiryYear,
      enckey: this.encryptionKey,
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(`${this.baseUrl}/charges?type=card`, payload, {
          headers: {
            Authorization: `Bearer ${this.secretKey}`,
            'Content-Type': 'application/json',
          },
        }),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('card-charge', error);
      throw new BadRequestException(
        `Card charge failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // REFUND
  // ========================================

  async refund(transactionId: string) {
    if (this.secretKey?.includes('your-secret-key')) {
      return {
        status: 'success',
        message: 'Mock refund successful',
      };
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `${this.baseUrl}/transactions/${transactionId}/refund`,
          {},
          {
            headers: {
              Authorization: `Bearer ${this.secretKey}`,
            },
          },
        ),
      );

      return response.data;
    } catch (error) {
      reportProviderFailure('refund', error);
      throw new BadRequestException(
        `Refund failed: ${error.response?.data?.message || error.message}`,
      );
    }
  }

  // ========================================
  // HELPER FUNCTIONS
  // ========================================

  private getPaymentOptions(method: string): string {
    switch (method) {
      case 'MTN_MOMO':
        return 'mobilemoneyrwanda';
      case 'AIRTEL_MONEY':
        return 'mobilemoneyrwanda';
      case 'CARD':
        return 'card';
      default:
        return 'card,mobilemoneyrwanda';
    }
  }
}

/**
 * The provider's own 4xx answers (declined card, bad OTP) are expected and stay invisible to
 * Sentry. An outage, timeout, 5xx, or a 401/403 (bad or expired API key) means payments are
 * failing for everyone, so those are reported (deduped, no provider message or payload).
 */
function reportProviderFailure(operation: string, error: unknown): void {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  if (typeof status === 'number' && status < 500 && status !== 401 && status !== 403) return;
  reportSilentFailure('payment', `provider-${operation}`, typeof status === 'number' ? `HTTP${status}` : error);
}
