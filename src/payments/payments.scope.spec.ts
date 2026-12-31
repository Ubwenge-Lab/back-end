import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PaymentsService, isRealProduction } from './payments.service';

/** Order o1 belongs to pharmacy ph1 / branch b1. */
function build(over: any = {}) {
  const prisma: any = {
    payment: {
      findUnique: jest.fn(async () => ({
        id: 'pay1',
        orderId: 'o1',
        status: 'PENDING',
        transactionId: null,
        order: {
          id: 'o1',
          pharmacyId: 'ph1',
          branchId: 'b1',
          paymentMethod: 'CASH',
          patient: { userId: 'u-alice' },
        },
        ...over,
      })),
      update: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
    },
    pharmacy: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.userId === 'owner1'
          ? { id: 'ph1' }
          : where.userId === 'owner2'
            ? { id: 'ph2' }
            : null,
      ),
    },
    branch: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.managerId === 'mgr1' ? { id: 'b1', pharmacyId: 'ph1' } : null,
      ),
    },
    staff: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.userId === 'cash1'
          ? { branch: { id: 'b1', pharmacyId: 'ph1' } }
          : where.userId === 'cash2'
            ? { branch: { id: 'b2', pharmacyId: 'ph2' } }
            : null,
      ),
    },
    order: {
      findUnique: jest.fn(async () => ({
        id: 'o1',
        status: 'PENDING',
        paymentStatus: 'PENDING',
        orderNumber: 'N1',
        patientPayment: 10,
        patient: { userId: 'u-alice', user: { email: 'a@b.c' } },
      })),
    },
  };
  const orders = { handlePaymentSuccess: jest.fn() };
  const svc = new PaymentsService(prisma, {} as any, {} as any, orders as any);
  return { svc, prisma, orders };
}

describe('GET /payments/verify/:orderId is read-only and branch scoped', () => {
  it('returns the status for a cashier of the order branch, without changing anything', async () => {
    const { svc, prisma, orders } = build();
    const r = await svc.getPaymentStatusByOrderId('o1', {
      sub: 'cash1',
      role: 'CASHIER',
    });
    expect(r).toMatchObject({ success: false, status: 'PENDING' });
    expect(prisma.payment.update).not.toHaveBeenCalled();
    expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
  });

  it.each(['cash2', 'owner2'])('%s (another pharmacy) gets 404', async (u) => {
    const { svc } = build();
    await expect(
      svc.getPaymentStatusByOrderId('o1', { sub: u, role: 'CASHIER' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('branch manager and pharmacy owner of the order are allowed; stranger is not', async () => {
    const { svc } = build();
    for (const u of ['mgr1', 'owner1'])
      await expect(
        svc.getPaymentStatusByOrderId('o1', { sub: u, role: 'PHARMACIST' }),
      ).resolves.toBeDefined();
    await expect(
      svc.getPaymentStatusByOrderId('o1', {
        sub: 'nobody',
        role: 'PHARMACIST',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('POST /payments/verify/:orderId (state change) is branch scoped', () => {
  it('cash order in the caller branch is settled', async () => {
    const { svc, prisma, orders } = build();
    await svc.manualVerifyByOrderId('o1', { sub: 'cash1', role: 'CASHIER' });
    expect(prisma.payment.update).toHaveBeenCalledTimes(1);
    expect(orders.handlePaymentSuccess).toHaveBeenCalledWith('o1');
  });

  it("another pharmacy's cashier gets 404 and nothing is settled", async () => {
    const { svc, prisma, orders } = build();
    await expect(
      svc.manualVerifyByOrderId('o1', { sub: 'cash2', role: 'CASHIER' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.payment.update).not.toHaveBeenCalled();
    expect(orders.handlePaymentSuccess).not.toHaveBeenCalled();
  });
});

describe('GET /payments/cashier/recent', () => {
  it('is filtered to the caller branch and selects trimmed patient fields', async () => {
    const { svc, prisma } = build();
    await svc.getRecentSuccessfulPayments({ sub: 'cash1', role: 'CASHIER' });
    const arg = prisma.payment.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      status: 'COMPLETED',
      order: { pharmacyId: 'ph1', branchId: 'b1' },
    });
    expect(arg.select.order.select.patient.select).toEqual({
      firstName: true,
      lastName: true,
    });
    expect(arg.include).toBeUndefined();
  });

  it('pharmacy owner is filtered by pharmacy; super admin is unfiltered; non-staff is 403', async () => {
    const { svc, prisma } = build();
    await svc.getRecentSuccessfulPayments({
      sub: 'owner1',
      role: 'PHARMACIST',
    });
    expect(prisma.payment.findMany.mock.calls[0][0].where.order).toEqual({
      pharmacyId: 'ph1',
    });
    await svc.getRecentSuccessfulPayments({ sub: 'su', role: 'SUPER_ADMIN' });
    expect(prisma.payment.findMany.mock.calls[1][0].where.order).toEqual({});
    await expect(
      svc.getRecentSuccessfulPayments({ sub: 'nobody', role: 'CASHIER' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('initiatePayment ownership', () => {
  it("another patient cannot start a payment on someone else's order", async () => {
    const { svc, prisma } = build();
    prisma.payment.create = jest.fn();
    await expect(
      svc.initiatePayment({ orderId: 'o1' } as any, 'u-mallory'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it('the order patient passes the ownership check', async () => {
    const { svc, prisma } = build();
    prisma.payment.findUnique = jest.fn(async () => null);
    prisma.payment.create = jest.fn(async () => {
      throw new Error('reached payment creation');
    });
    await expect(
      svc.initiatePayment({ orderId: 'o1' } as any, 'u-alice'),
    ).rejects.toThrow('reached payment creation');
  });
});

describe('mock payment webhook', () => {
  it('is disabled in real production, still available in staging and test', async () => {
    expect(isRealProduction({ NODE_ENV: 'production' } as any)).toBe(true);
    expect(
      isRealProduction({
        NODE_ENV: 'production',
        APP_ENV: 'production',
      } as any),
    ).toBe(true);
    expect(
      isRealProduction({ NODE_ENV: 'production', APP_ENV: 'staging' } as any),
    ).toBe(false);
    expect(isRealProduction({ NODE_ENV: 'test' } as any)).toBe(false);

    const { svc } = build();
    const prev = { a: process.env.APP_ENV, n: process.env.NODE_ENV };
    process.env.APP_ENV = 'production';
    try {
      await expect(
        svc.handleMockWebhookCallback({
          transactionReference: 'x',
          status: 'SUCCESS',
        } as any),
      ).rejects.toBeInstanceOf(NotFoundException);
    } finally {
      if (prev.a === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = prev.a;
    }
  });
});
