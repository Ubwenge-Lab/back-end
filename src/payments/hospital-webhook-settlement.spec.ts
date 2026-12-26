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
      invoice: {
        id: 'hi-1',
        paymentStatus: 'UNPAID',
        totalAmount: 10000,
        patient: { insuranceCoverage: 50 },
        ...invoice,
      } as Record<string, unknown>,
    };
    const store = new Map<string, any>();
    const events = {
      findUnique: jest.fn(
        async ({ where }: any) =>
          store.get(where.provider_eventRef.eventRef) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        store.set(data.eventRef, data);
        return data;
      }),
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
      webhookEvent: events,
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
      transactionRef: 'TX-1',
      amount: 10000,
      currency: 'RWF',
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
      transactionRef: 'TX-2',
      amount: 5000,
      currency: 'RWF',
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
      transactionRef: 'TX-3',
      amount: 5000,
      currency: 'RWF',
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
      transactionRef: 'TX-F',
      amount: 5000,
      currency: 'RWF',
    } as any);
    expect(state.invoice.paymentStatus).toBe('UNPAID');
    expect(res.status).toBe('failed');
  });

  const ok = (over: Record<string, unknown> = {}) =>
    ({
      invoiceId: 'hi-1',
      status: 'SUCCESSFUL',
      transactionRef: 'TX-OK',
      amount: 10000,
      currency: 'RWF',
      ...over,
    }) as any;

  it('a wrong amount changes nothing and records no event', async () => {
    const { service, state, tx } = build({ insuranceCovered: false });
    for (const amount of [1, 9999.99, 10000.01, 99999]) {
      const res = await service.processHospitalPaymentWebhook(ok({ amount }));
      expect(res).toEqual({ status: 'failed', message: 'Amount mismatch' });
    }
    expect(state.invoice.paymentStatus).toBe('UNPAID');
    expect(tx.webhookEvent.create).not.toHaveBeenCalled();
  });

  it('an insured invoice must be paid at the patient share, not the total', async () => {
    const { service, state } = build({
      insuranceCovered: true,
      insuranceClaim: { status: 'PENDING' },
    });
    const bad = await service.processHospitalPaymentWebhook(
      ok({ amount: 10000 }),
    );
    expect(bad.message).toBe('Amount mismatch');
    const good = await service.processHospitalPaymentWebhook(
      ok({ amount: 5000 }),
    );
    expect(good.status).toBe('success');
    expect(state.invoice.paymentStatus).toBe('INSURANCE_PENDING');
  });

  it('a wrong currency is refused', async () => {
    const { service, state } = build({ insuranceCovered: false });
    const res = await service.processHospitalPaymentWebhook(
      ok({ currency: 'USD' }),
    );
    expect(res).toEqual({ status: 'failed', message: 'Invalid currency' });
    expect(state.invoice.paymentStatus).toBe('UNPAID');
  });

  it('a replay of the same event is acknowledged once and settles once', async () => {
    const { service, tx } = build({ insuranceCovered: false });
    const first = await service.processHospitalPaymentWebhook(ok());
    const second = await service.processHospitalPaymentWebhook(ok());
    expect(first.message).toBe('Invoice transitioned to PAID');
    expect(second.status).toBe('success');
    expect(tx.webhookEvent.create).toHaveBeenCalledTimes(1);
    expect(tx.hospitalInvoice.update).toHaveBeenCalledTimes(1);
  });

  it('the same provider reference cannot settle a different invoice', async () => {
    const { service, tx } = build({ insuranceCovered: false });
    await service.processHospitalPaymentWebhook(ok());
    tx.hospitalInvoice.findUnique.mockResolvedValueOnce({
      id: 'hi-2',
      paymentStatus: 'UNPAID',
      totalAmount: 10000,
      insuranceCovered: false,
      patient: { insuranceCoverage: 0 },
    } as any);
    const res = await service.processHospitalPaymentWebhook(
      ok({ invoiceId: 'hi-2' }),
    );
    expect(res).toEqual({
      status: 'failed',
      message: 'Transaction already used',
    });
  });

  it('a concurrent duplicate insert (unique violation) is reported, not a 500', async () => {
    const { service, tx } = build({ insuranceCovered: false });
    tx.webhookEvent.create.mockRejectedValueOnce(
      Object.assign(new Error('dup'), { code: 'P2002' }),
    );
    const res = await service.processHospitalPaymentWebhook(ok());
    expect(res).toEqual({
      status: 'failed',
      message: 'Transaction already used',
    });
  });
});
