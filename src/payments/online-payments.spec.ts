import {
  assertOnlinePaymentAllowed,
  onlinePaymentsEnabled,
  OnlinePaymentsDisabledException,
} from './online-payments';
import { PaymentsService } from './payments.service';

describe('online payments kill switch', () => {
  const prev = process.env.ONLINE_PAYMENTS_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.ONLINE_PAYMENTS_ENABLED;
    else process.env.ONLINE_PAYMENTS_ENABLED = prev;
  });

  it('is off by default and on only for true/1', () => {
    expect(onlinePaymentsEnabled({})).toBe(false);
    expect(onlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: 'false' })).toBe(false);
    expect(onlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: 'yes' })).toBe(false);
    expect(onlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: 'TRUE' })).toBe(true);
    expect(onlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: '1' })).toBe(true);
  });

  it('refuses only online methods, with a stable code', () => {
    for (const m of ['MTN_MOMO', 'AIRTEL_MONEY', 'CARD']) {
      expect(() => assertOnlinePaymentAllowed(m, {})).toThrow(
        OnlinePaymentsDisabledException,
      );
    }
    for (const m of ['CASH', 'INSURANCE']) {
      expect(() => assertOnlinePaymentAllowed(m, {})).not.toThrow();
    }
    expect(() =>
      assertOnlinePaymentAllowed('CARD', { ONLINE_PAYMENTS_ENABLED: 'true' }),
    ).not.toThrow();
    const e = new OnlinePaymentsDisabledException();
    expect(e.getStatus()).toBe(422);
    expect((e.getResponse() as any).code).toBe('ONLINE_PAYMENTS_DISABLED');
    expect((e.getResponse() as any).message).toMatch(/choose cash/);
  });

  describe('PaymentsService', () => {
    let prisma: any;
    let flw: any;
    let orders: any;
    let service: PaymentsService;
    const order = (paymentMethod: string) => ({
      id: 'order-1',
      orderNumber: 'ORD-1',
      paymentStatus: 'PENDING',
      status: 'PENDING',
      paymentMethod,
      patientPayment: 5000,
      insuranceCoverage: 0,
      patient: { userId: 'u1', firstName: 'A', lastName: 'B', phone: '1', user: { email: 'a@x.rw' } },
    });
    beforeEach(() => {
      prisma = {
        order: { findUnique: jest.fn() },
        payment: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn(async ({ data }: any) => ({ id: 'pay-1', ...data })),
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        hospitalInvoice: { findUnique: jest.fn() },
        $transaction: jest.fn(),
      };
      flw = {
        chargeMobileMoney: jest.fn().mockResolvedValue({ data: { flw_ref: 'r' } }),
        initializePayment: jest.fn().mockResolvedValue({ data: {} }),
      };
      orders = { create: jest.fn(), handlePaymentSuccess: jest.fn() };
      service = new PaymentsService(prisma, flw, { create: jest.fn() } as any, orders);
      delete process.env.ONLINE_PAYMENTS_ENABLED;
    });

    it('off: initiation of an online order is refused before any payment row or provider call', async () => {
      prisma.order.findUnique.mockResolvedValue(order('MTN_MOMO'));
      await expect(
        service.initiatePayment({ orderId: 'order-1', phoneNumber: '0780000000' } as any, 'u1'),
      ).rejects.toBeInstanceOf(OnlinePaymentsDisabledException);
      expect(prisma.payment.create).not.toHaveBeenCalled();
      expect(flw.chargeMobileMoney).not.toHaveBeenCalled();
    });

    it('off: checkout with an online method creates no order', async () => {
      await expect(
        service.checkout('u1', { paymentMethod: 'CARD', phoneNumber: undefined } as any),
      ).rejects.toBeInstanceOf(OnlinePaymentsDisabledException);
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('off: hospital checkout session with an online method is refused', async () => {
      await expect(
        service.createCheckoutSession({ invoiceId: 'i', method: 'AIRTEL_MONEY', amount: 1 } as any, {
          userId: 'u1',
          role: 'PATIENT',
        }),
      ).rejects.toBeInstanceOf(OnlinePaymentsDisabledException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('off: a cash order still gets its pending payment', async () => {
      prisma.order.findUnique.mockResolvedValue(order('CASH'));
      const res: any = await service.initiatePayment({ orderId: 'order-1' } as any, 'u1');
      expect(res.status).toBe('pending');
      expect(prisma.payment.create).toHaveBeenCalledTimes(1);
      expect(flw.chargeMobileMoney).not.toHaveBeenCalled();
    });

    it('off: a late MTN callback for an earlier payment is still acknowledged and settled', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        patientId: 'p1',
        paymentStatus: 'PENDING',
        payment: { id: 'pay-1', status: 'PENDING', amount: 5000 },
      });
      const res: any = await service.processMtnPayment({
        externalId: 'order-1',
        status: 'SUCCESSFUL',
        amount: '5000',
        currency: 'RWF',
        financialTransactionId: 'tx-1',
      } as any);
      expect(res.status).toBe('success');
      expect(prisma.payment.create).not.toHaveBeenCalled();
      expect(orders.handlePaymentSuccess).toHaveBeenCalledWith('order-1');
    });

    it('on: initiation reaches the (mocked) adapter', async () => {
      process.env.ONLINE_PAYMENTS_ENABLED = 'true';
      prisma.order.findUnique.mockResolvedValue(order('MTN_MOMO'));
      await service.initiatePayment({ orderId: 'order-1', phoneNumber: '0780000000' } as any, 'u1');
      expect(flw.chargeMobileMoney).toHaveBeenCalledTimes(1);
    });
  });
});
