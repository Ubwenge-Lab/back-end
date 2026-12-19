import { NotFoundException } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { WebhookAuthGuard } from '../prescriptions/guards/webhook-auth.guard';

/**
 * Daybreak C3 (sibling path): provider callbacks are public to JWT, so they
 * must (1) authenticate the caller and (2) never trust the body to settle a
 * payment for the wrong amount, twice, or over a COMPLETED row.
 */
describe('payment webhooks (Daybreak C3)', () => {
  describe('route protection', () => {
    it.each([
      ['handleMtnWebhook'],
      ['handleHospitalWebhook'],
      ['handleCallback'],
    ])('%s requires WebhookAuthGuard', (handler) => {
      const guards: any[] =
        Reflect.getMetadata(
          '__guards__',
          (PaymentsController.prototype as any)[handler],
        ) ?? [];
      expect(guards).toContain(WebhookAuthGuard);
    });
  });

  describe('processMtnPayment', () => {
    let payments: any[];
    let orders: any[];
    let prisma: any;
    let ordersSvc: { handlePaymentSuccess: jest.Mock };
    let notifications: { create: jest.Mock };
    let service: PaymentsService;

    const cb = (over: any = {}) => ({
      financialTransactionId: 'mtn-tx-1',
      externalId: 'order-1',
      amount: '5000',
      currency: 'RWF',
      status: 'SUCCESSFUL' as const,
      ...over,
    });

    beforeEach(() => {
      payments = [
        { id: 'pay-1', orderId: 'order-1', amount: 5000, status: 'PENDING', transactionId: null },
      ];
      // order.total (8000) is larger than the insured payable (5000)
      orders = [
        { id: 'order-1', patientId: 'pat-1', total: 8000, paymentStatus: 'PENDING' },
      ];
      prisma = {
        order: {
          findUnique: jest.fn(async ({ where }: any) => {
            const o = orders.find((o) => o.id === where.id);
            if (!o) return null;
            const p = payments.find((p) => p.orderId === o.id) ?? null;
            return { ...o, payment: p && { ...p } };
          }),
        },
        payment: {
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
      ordersSvc = { handlePaymentSuccess: jest.fn().mockResolvedValue(undefined) };
      notifications = { create: jest.fn().mockResolvedValue(undefined) };
      service = new PaymentsService(
        prisma,
        {} as any,
        notifications as any,
        ordersSvc as any,
      );
    });

    it('settles when the amount equals this payment (insured payable, not order.total)', async () => {
      const r = await service.processMtnPayment(cb() as any);
      expect(r.status).toBe('success');
      expect(payments[0].status).toBe('COMPLETED');
      expect(ordersSvc.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });

    it.each(['4999', '1', '5001', '0', 'abc', '5000.001'])(
      'rejects a callback with amount %s: nothing settled',
      async (amount) => {
        const r = await service.processMtnPayment(cb({ amount }) as any);
        expect(r.status).toBe('failed');
        expect(payments[0].status).not.toBe('COMPLETED');
        expect(ordersSvc.handlePaymentSuccess).not.toHaveBeenCalled();
      },
    );

    it('rejects a non-RWF currency', async () => {
      const r = await service.processMtnPayment(cb({ currency: 'USD' }) as any);
      expect(r.status).toBe('failed');
      expect(ordersSvc.handlePaymentSuccess).not.toHaveBeenCalled();
    });

    it('unknown order, or order without a payment, is a 404', async () => {
      await expect(
        service.processMtnPayment(cb({ externalId: 'nope' }) as any),
      ).rejects.toBeInstanceOf(NotFoundException);
      payments.length = 0;
      await expect(service.processMtnPayment(cb() as any)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('a replayed callback does not fulfil twice', async () => {
      await service.processMtnPayment(cb() as any);
      await service.processMtnPayment(cb() as any);
      expect(ordersSvc.handlePaymentSuccess).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledTimes(1);
    });

    it('concurrent callbacks fulfil once (conditional transition)', async () => {
      await Promise.all([
        service.processMtnPayment(cb() as any),
        service.processMtnPayment(cb() as any),
      ]);
      expect(ordersSvc.handlePaymentSuccess).toHaveBeenCalledTimes(1);
    });

    it('a FAILED callback never overwrites a COMPLETED payment', async () => {
      payments[0].status = 'COMPLETED';
      orders[0].paymentStatus = 'COMPLETED';
      await service.processMtnPayment(cb({ status: 'FAILED' }) as any);
      expect(payments[0].status).toBe('COMPLETED');
    });

    it('a FAILED callback fails an open payment', async () => {
      const r = await service.processMtnPayment(cb({ status: 'TIMEOUT' }) as any);
      expect(r.status).toBe('failed');
      expect(payments[0].status).toBe('FAILED');
    });

    it('a transaction id already used by another payment is refused (unique constraint)', async () => {
      prisma.payment.updateMany.mockRejectedValueOnce({ code: 'P2002' });
      const r = await service.processMtnPayment(cb() as any);
      expect(r.status).toBe('failed');
      expect(ordersSvc.handlePaymentSuccess).not.toHaveBeenCalled();
    });
  });
});
