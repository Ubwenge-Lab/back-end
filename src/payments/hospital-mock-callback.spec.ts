import { PaymentsService } from './payments.service';
import { obsMetrics } from '../observability/metrics';

jest.mock('../observability/metrics', () => ({
  obsMetrics: {
    paymentInitiated: jest.fn(),
    paymentSettled: jest.fn(),
  },
}));

/**
 * Mock hospital payment callback: an insured invoice is settled only when the
 * patient's share is paid AND the insurer's claim is PAID. A cash invoice is
 * settled by the one payment. Also checks the payments_settled metric.
 */
describe('PaymentsService mock hospital callback', () => {
  let state: {
    payment: any;
    core: any;
    hospital: any;
  };
  let service: PaymentsService;
  const settled = obsMetrics.paymentSettled as jest.Mock;

  const build = (over: {
    insured: boolean;
    claim?: string | null;
    coverage?: number;
  }) => {
    state = {
      payment: {
        id: 'pay-1',
        invoiceId: 'core-1',
        amount: 3000,
        status: 'PENDING',
      },
      core: { id: 'core-1', appointmentId: 'appt-1', status: 'UNPAID' },
      hospital: {
        id: 'hi-1',
        appointmentId: 'appt-1',
        totalAmount: 15000,
        insuranceCovered: over.insured,
        paymentStatus: over.insured ? 'INSURANCE_PENDING' : 'UNPAID',
        insuranceClaim: over.claim ? { status: over.claim } : null,
        patient: { insuranceCoverage: over.coverage ?? 80 },
      },
    };
    const tx = {
      hospitalPayment: {
        findUnique: jest.fn(async () => ({ ...state.payment })),
        update: jest.fn(async ({ data }: any) =>
          Object.assign(state.payment, data),
        ),
        aggregate: jest.fn(async () => ({
          _sum: {
            amount:
              state.payment.status === 'COMPLETED' ? state.payment.amount : 0,
          },
        })),
      },
      invoice: {
        findUnique: jest.fn(async () => state.core),
        findFirst: jest.fn(async () => ({ id: state.core.id })),
        update: jest.fn(async ({ data }: any) =>
          Object.assign(state.core, data),
        ),
      },
      hospitalInvoice: {
        findUnique: jest.fn(async () => state.hospital),
        update: jest.fn(async ({ data }: any) =>
          Object.assign(state.hospital, data),
        ),
      },
    };
    const prisma: any = { $transaction: jest.fn((cb: any) => cb(tx)) };
    service = new PaymentsService(prisma, {} as any, {} as any, {} as any);
  };
  const callback = (status: 'SUCCESS' | 'FAILED') =>
    service.handleMockWebhookCallback({
      transactionReference: 'pay-1',
      status,
    });

  beforeEach(() => settled.mockClear());

  it('cash invoice: the payment settles it fully', async () => {
    build({ insured: false });
    state.payment.amount = 15000;
    await callback('SUCCESS');
    expect(state.hospital.paymentStatus).toBe('PAID');
    expect(state.core.status).toBe('PAID');
  });

  it('insured, claim still PENDING: patient share recorded, invoice stays INSURANCE_PENDING', async () => {
    build({ insured: true, claim: 'PENDING' });
    await callback('SUCCESS');
    expect(state.payment.status).toBe('COMPLETED');
    expect(state.hospital.paymentStatus).toBe('INSURANCE_PENDING');
    expect(state.core.status).toBe('PARTIAL');
  });

  it('insured, claim PAID and patient share paid: invoice becomes PAID', async () => {
    build({ insured: true, claim: 'PAID' });
    await callback('SUCCESS');
    expect(state.hospital.paymentStatus).toBe('PAID');
    expect(state.core.status).toBe('PAID');
  });

  it('insured, no claim row yet: not PAID', async () => {
    build({ insured: true, claim: null });
    await callback('SUCCESS');
    expect(state.hospital.paymentStatus).toBe('INSURANCE_PENDING');
  });

  it('insured, patient pays less than their share: not PAID even if claim PAID', async () => {
    build({ insured: true, claim: 'PAID' });
    state.payment.amount = 1000;
    await callback('SUCCESS');
    expect(state.hospital.paymentStatus).toBe('INSURANCE_PENDING');
  });

  it('failed callback leaves the invoice untouched', async () => {
    build({ insured: true, claim: 'PAID' });
    await callback('FAILED');
    expect(state.payment.status).toBe('FAILED');
    expect(state.hospital.paymentStatus).toBe('INSURANCE_PENDING');
  });

  it('counts payments_settled success and failed', async () => {
    build({ insured: false });
    await callback('SUCCESS');
    expect(settled).toHaveBeenLastCalledWith('success');
    build({ insured: false });
    await callback('FAILED');
    expect(settled).toHaveBeenLastCalledWith('failed');
    expect(settled).toHaveBeenCalledTimes(2);
  });

  describe('processHospitalPaymentWebhook metric', () => {
    const build2 = (paymentStatus: string) => {
      const tx = {
        hospitalInvoice: {
          findUnique: jest.fn(async () => ({
            id: 'hi-1',
            paymentStatus,
            totalAmount: 1000,
            insuranceCovered: false,
          })),
          update: jest.fn(async () => ({})),
        },
        webhookEvent: {
          findUnique: jest.fn(async () => null),
          create: jest.fn(async () => ({})),
        },
      };
      const prisma: any = { $transaction: jest.fn((cb: any) => cb(tx)) };
      service = new PaymentsService(prisma, {} as any, {} as any, {} as any);
    };

    it('counts success, failed, and not a replay on a paid invoice', async () => {
      build2('UNPAID');
      await service.processHospitalPaymentWebhook({
        invoiceId: 'hi-1',
        status: 'SUCCESSFUL',
        transactionRef: 'TX-1',
        amount: 1000,
        currency: 'RWF',
      } as any);
      expect(settled).toHaveBeenLastCalledWith('success');
      await service.processHospitalPaymentWebhook({
        invoiceId: 'hi-1',
        status: 'FAILED',
        transactionRef: 'TX-2',
        amount: 1000,
        currency: 'RWF',
      } as any);
      expect(settled).toHaveBeenLastCalledWith('failed');
      settled.mockClear();
      build2('PAID');
      await service.processHospitalPaymentWebhook({
        invoiceId: 'hi-1',
        status: 'SUCCESSFUL',
        transactionRef: 'TX-1',
        amount: 1000,
        currency: 'RWF',
      } as any);
      expect(settled).not.toHaveBeenCalled();
    });
  });
});
