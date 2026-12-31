import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentsService } from './payments.service';

/**
 * Daybreak C3: provider transaction substitution. The prisma mock is a small
 * in-memory store that honours the conditional `where` of updateMany, so the
 * tests fail if the PENDING->COMPLETED guard or the unique-transaction check
 * is removed.
 */
describe('PaymentsService provider verification (Daybreak C3)', () => {
  let payments: any[];
  let prisma: any;
  let flw: any;
  let orders: { handlePaymentSuccess: jest.Mock };
  let notifications: { create: jest.Mock };
  let service: PaymentsService;

  const mkPayment = (over: any = {}) => ({
    id: 'pay-1',
    orderId: 'order-1',
    txRef: 'EVZ-ORD-1-uuid',
    amount: 100000,
    status: 'PENDING',
    paymentMethod: 'MTN_MOMO',
    transactionId: null,
    flutterwaveRef: 'flw-1',
    order: {
      id: 'order-1',
      orderNumber: 'ORD-1',
      patientId: 'patient-1',
      pharmacyId: 'ph-1',
      patient: { userId: 'user-1', user: { email: 'alice@example.com' } },
    },
    ...over,
  });
  const provider = (over: any = {}) => ({
    status: 'success',
    data: {
      status: 'successful',
      id: 111,
      tx_ref: 'EVZ-ORD-1-uuid',
      amount: 100000,
      currency: 'RWF',
      customer: { email: 'alice@example.com' },
      ...over,
    },
  });
  const dto = { paymentId: 'pay-1', transactionId: '111' };
  const stateOf = (id = 'pay-1') => payments.find((p) => p.id === id);

  beforeEach(() => {
    payments = [mkPayment()];
    prisma = {
      payment: {
        findUnique: jest.fn(async ({ where }: any) => {
          const p = payments.find(
            (p) =>
              (where.id && p.id === where.id) ||
              (where.orderId && p.orderId === where.orderId),
          );
          return p ? structuredClone(p) : null;
        }),
        findFirst: jest.fn(async ({ where }: any) => {
          const p = payments.find(
            (p) =>
              p.transactionId === where.transactionId &&
              p.id !== where.id.not,
          );
          return p ? { id: p.id } : null;
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const allowed = where.status?.in ?? [where.status];
          const p = payments.find(
            (p) => p.id === where.id && allowed.includes(p.status),
          );
          if (p) Object.assign(p, data);
          return { count: p ? 1 : 0 };
        }),
      },
    };
    flw = { verifyPayment: jest.fn(async () => provider()) };
    orders = { handlePaymentSuccess: jest.fn().mockResolvedValue(undefined) };
    notifications = { create: jest.fn().mockResolvedValue(undefined) };
    service = new PaymentsService(
      prisma,
      flw,
      notifications as any,
      orders as any,
    );
  });

  describe('verifyPayment', () => {
    it('settles a payment whose provider transaction matches, exactly once', async () => {
      await expect(service.verifyPayment(dto, 'user-1')).resolves.toMatchObject(
        { success: true },
      );
      expect(stateOf().status).toBe('COMPLETED');
      expect(stateOf().transactionId).toBe('111');
      expect(orders.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });

    it('substitution: an unused successful RWF 1 transaction cannot complete a RWF 100,000 payment', async () => {
      flw.verifyPayment.mockResolvedValue(
        provider({ amount: 1, tx_ref: 'attackers-own-ref' }),
      );
      await expect(service.verifyPayment(dto, 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stateOf().status).toBe('PENDING');
      expect(stateOf().transactionId).toBeNull();
      expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
    });

    it.each([
      ['amount', { amount: 99999 }],
      ['currency', { currency: 'USD' }],
      ['tx_ref', { tx_ref: 'EVZ-ORD-2-other' }],
      ['customer', { customer: { email: 'mallory@example.com' } }],
    ])('rejects a %s mismatch individually, no side effects', async (_n, over) => {
      flw.verifyPayment.mockResolvedValue(provider(over));
      await expect(service.verifyPayment(dto, 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stateOf().status).toBe('PENDING');
      expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('rejects a payment that has no stored tx_ref (legacy row)', async () => {
      payments[0].txRef = null;
      await expect(service.verifyPayment(dto, 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stateOf().status).toBe('PENDING');
    });

    it('a transaction that already settled another payment cannot settle this one', async () => {
      payments.push(
        mkPayment({
          id: 'pay-2',
          orderId: 'order-2',
          txRef: 'EVZ-ORD-2-uuid',
          status: 'COMPLETED',
          transactionId: '111',
        }),
      );
      await expect(service.verifyPayment(dto, 'user-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stateOf('pay-1').status).toBe('PENDING');
      expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
    });

    it('replaying a settled payment does not fulfil the order again', async () => {
      await service.verifyPayment(dto, 'user-1');
      await service.verifyPayment(dto, 'user-1');
      expect(orders.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });

    it('concurrent verifications fulfil the order once (conditional transition)', async () => {
      await Promise.all([
        service.verifyPayment(dto, 'user-1'),
        service.verifyPayment(dto, 'user-1'),
      ]);
      expect(orders.handlePaymentSuccess).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledTimes(2); // patient + pharmacy, once
    });

    it("a patient cannot verify someone else's payment", async () => {
      await expect(
        service.verifyPayment(dto, 'user-mallory'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(flw.verifyPayment).not.toHaveBeenCalled();
    });

    it('a failed provider status never overwrites a COMPLETED payment', async () => {
      payments[0].status = 'COMPLETED';
      flw.verifyPayment.mockResolvedValue(provider({ status: 'failed' }));
      await service.verifyPayment(dto, 'user-1');
      expect(stateOf().status).toBe('COMPLETED');
    });
  });

  describe('manualVerifyByOrderId', () => {
    beforeEach(() => {
      payments[0].transactionId = '111';
    });

    it('rejects a substituted transaction (binding failure is not masked as "unreachable")', async () => {
      flw.verifyPayment.mockResolvedValue(provider({ amount: 1 }));
      await expect(
        service.manualVerifyByOrderId('order-1', { sub: 'staff', role: 'SUPER_ADMIN' }),
      ).rejects.toThrow('Provider transaction does not match');
      expect(stateOf().status).toBe('PENDING');
      expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
    });

    it('settles a matching transaction once', async () => {
      await service.manualVerifyByOrderId('order-1', { sub: 'staff', role: 'SUPER_ADMIN' });
      await service.manualVerifyByOrderId('order-1', { sub: 'staff', role: 'SUPER_ADMIN' });
      expect(stateOf().status).toBe('COMPLETED');
      expect(orders.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });
  });

  describe('validateOTP', () => {
    beforeEach(() => {
      flw.validateMobileMoneyOTP = jest.fn(async () => ({
        data: { status: 'successful', id: 111 },
      }));
    });

    it('re-verifies and binds the transaction before completing', async () => {
      flw.verifyPayment.mockResolvedValue(provider({ currency: 'USD' }));
      await expect(
        service.validateOTP('pay-1', '123456', 'user-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(stateOf().status).toBe('PENDING');
      expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
    });

    it('completes a matching payment once', async () => {
      await service.validateOTP('pay-1', '123456', 'user-1');
      expect(stateOf().status).toBe('COMPLETED');
      expect(orders.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });

    it("a patient cannot validate someone else's OTP flow", async () => {
      await expect(
        service.validateOTP('pay-1', '123456', 'user-mallory'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(flw.validateMobileMoneyOTP).not.toHaveBeenCalled();
    });
  });

  describe('initiatePayment', () => {
    const prevFlag = process.env.ONLINE_PAYMENTS_ENABLED;
    beforeEach(() => {
      process.env.ONLINE_PAYMENTS_ENABLED = 'true';
    });
    afterEach(() => {
      if (prevFlag === undefined) delete process.env.ONLINE_PAYMENTS_ENABLED;
      else process.env.ONLINE_PAYMENTS_ENABLED = prevFlag;
    });

    it('stores a random server-generated tx_ref before charging, and charges with the same one', async () => {
      const order = {
        id: 'order-9',
        orderNumber: 'ORD-9',
        paymentStatus: 'PENDING',
        status: 'PENDING',
        paymentMethod: 'MTN_MOMO',
        patientPayment: 5000,
        insuranceCoverage: 0,
        patient: {
          firstName: 'A',
          lastName: 'B',
          phone: '1',
          user: { email: 'a@x.rw' },
        },
      };
      const callOrder: string[] = [];
      prisma.order = { findUnique: jest.fn().mockResolvedValue(order) };
      prisma.payment.findUnique = jest.fn().mockResolvedValue(null);
      prisma.payment.create = jest.fn(async ({ data }: any) => {
        callOrder.push('create');
        return { id: 'pay-9', ...data };
      });
      prisma.payment.update = jest.fn().mockResolvedValue({});
      flw.chargeMobileMoney = jest.fn(async () => {
        callOrder.push('charge');
        return { data: { flw_ref: 'r' } };
      });

      await service.initiatePayment({
        orderId: 'order-9',
        phoneNumber: '0780000000',
      } as any);

      const stored = prisma.payment.create.mock.calls[0][0].data.txRef;
      expect(stored).toMatch(/^EVZ-ORD-9-[0-9a-f-]{36}$/);
      expect(flw.chargeMobileMoney.mock.calls[0][0].txRef).toBe(stored);
      expect(callOrder).toEqual(['create', 'charge']);
    });
  });
});
