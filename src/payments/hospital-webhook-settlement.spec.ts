import { PaymentsService } from './payments.service';

jest.mock('../observability/metrics', () => ({
  obsMetrics: {
    paymentInitiated: jest.fn(),
    paymentSettled: jest.fn(),
  },
}));

/**
 * Hospital payment webhook: a payment settles the patient's share; an insured
 * invoice is fully PAID only when the insurer's claim is PAID as well.
 */
describe('PaymentsService hospital payment webhook settlement', () => {
  function build(invoice: Record<string, unknown>) {
    const state = {
      invoice: { id: 'hi-1', paymentStatus: 'UNPAID', ...invoice } as Record<
        string,
        unknown
      >,
    };
    const tx = {
      hospitalInvoice: {
        findUnique: jest.fn(async () => state.invoice),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(state.invoice, data);
          return state.invoice;
        }),
      },
      invoice: { updateMany: jest.fn() },
    };
    const prisma: any = { $transaction: jest.fn((cb: any) => cb(tx)) };
    const service = new PaymentsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, tx, state };
  }

  it('a cash invoice transitions straight to PAID', async () => {
    const { service, tx, state } = build({ insuranceCovered: false });
    const res = await service.processHospitalPaymentWebhook({
      invoiceId: 'hi-1',
      status: 'SUCCESSFUL',
    } as any);
    expect(state.invoice.paymentStatus).toBe('PAID');
    expect(res.message).toBe('Invoice transitioned to PAID');
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
  });

  it('an insured invoice with a pending claim stays INSURANCE_PENDING and the core invoice is PARTIAL', async () => {
    const { service, tx, state } = build({
      insuranceCovered: true,
      appointmentId: 'appt-1',
      insuranceClaim: { status: 'PENDING' },
    });
    const res = await service.processHospitalPaymentWebhook({
      invoiceId: 'hi-1',
      status: 'SUCCESSFUL',
    } as any);
    expect(state.invoice.paymentStatus).toBe('INSURANCE_PENDING');
    expect(tx.invoice.updateMany).toHaveBeenCalledWith({
      where: { appointmentId: 'appt-1' },
      data: { status: 'PARTIAL' },
    });
    expect(res.message).toContain('waiting for the insurer');
  });

  it('an insured invoice whose claim is already PAID settles fully', async () => {
    const { service, tx, state } = build({
      insuranceCovered: true,
      appointmentId: 'appt-1',
      insuranceClaim: { status: 'PAID' },
    });
    await service.processHospitalPaymentWebhook({
      invoiceId: 'hi-1',
      status: 'SUCCESSFUL',
    } as any);
    expect(state.invoice.paymentStatus).toBe('PAID');
    expect(tx.invoice.updateMany).toHaveBeenCalledWith({
      where: { appointmentId: 'appt-1' },
      data: { status: 'PAID' },
    });
  });

  it('a failed payment leaves the invoice untouched', async () => {
    const { service, state } = build({
      insuranceCovered: true,
      appointmentId: 'appt-1',
      insuranceClaim: { status: 'PENDING' },
    });
    const res = await service.processHospitalPaymentWebhook({
      invoiceId: 'hi-1',
      status: 'FAILED',
    } as any);
    expect(state.invoice.paymentStatus).toBe('UNPAID');
    expect(res.status).toBe('failed');
  });
});
