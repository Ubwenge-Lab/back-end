import { BadRequestException } from '@nestjs/common';
import { OrdersService } from './orders.service';

/**
 * Fake prisma: order.updateMany honours the conditional where (id, patientId,
 * status in/equals); $transaction rolls back on throw. Tests therefore fail
 * if cancellation stops being an atomic conditional transition.
 */
function setup(status = 'PENDING') {
  const db: any = {
    order: { id: 'o1', patientId: 'pat1', pharmacyId: 'ph1', branchId: 'b1', orderNumber: 'N1', status },
    stock: { m1: 3 },
    items: [{ medicationId: 'm1', quantity: 7 }],
  };
  const matches = (v: any, cond: any) =>
    cond == null ? true : cond.in ? cond.in.includes(v) : v === cond;
  let lock: Promise<unknown> = Promise.resolve();
  const client: any = {
    order: {
      findUnique: async () => ({ ...db.order, orderItems: db.items.map((i: any) => ({ ...i })) }),
      findUniqueOrThrow: async () => ({ ...db.order, orderItems: db.items }),
      updateMany: async ({ where, data }: any) => {
        const o = db.order;
        if (o.id !== where.id || !matches(o.patientId, where.patientId) || !matches(o.status, where.status)) {
          return { count: 0 };
        }
        o.status = data.status;
        return { count: 1 };
      },
    },
    medication: {
      update: async ({ where, data }: any) => {
        db.stock[where.id] += data.quantity.increment;
      },
    },
    // Transactions are serialised (like row locks) and roll back on throw.
    // The service's pre-transaction read is still stale for the loser, so
    // only the conditional write inside the tx can reject it.
    $transaction: async (fn: any) => {
      const run = async () => {
        const snap = JSON.parse(JSON.stringify(db));
        try {
          return await fn(client);
        } catch (e) {
          Object.keys(snap).forEach((k) => (db[k] = snap[k]));
          throw e;
        }
      };
      const p = lock.then(run, run);
      lock = p.catch(() => undefined);
      return p;
    },
  };
  const service = new OrdersService(
    client,
    { findByUserId: async () => ({ id: 'pat1' }) } as any,
    {} as any,
    { restoreStock: async () => { throw new Error('must not be used outside tx'); } } as any,
    { create: async () => ({}) } as any,
    {} as any,
  );
  return { db, service };
}

describe('Order cancellation stock integrity', () => {
  it('first cancel restores stock once; sequential replay is rejected', async () => {
    const { db, service } = setup();
    await service.cancel('o1', 'u1', {} as any);
    expect(db.stock.m1).toBe(10);
    await expect(service.cancel('o1', 'u1', {} as any)).rejects.toThrow(BadRequestException);
    expect(db.stock.m1).toBe(10);
  });

  it('concurrent cancels restore stock exactly once', async () => {
    const { db, service } = setup();
    const r = await Promise.allSettled([
      service.cancel('o1', 'u1', {} as any),
      service.cancel('o1', 'u1', {} as any),
    ]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(db.stock.m1).toBe(10);
  });

  it('cancelling an already CANCELLED order is rejected without stock change', async () => {
    const { db, service } = setup('CANCELLED');
    await expect(service.cancel('o1', 'u1', {} as any)).rejects.toThrow(BadRequestException);
    expect(db.stock.m1).toBe(3);
  });

  it('concurrent cancel + stale-read cancel loses the conditional transition', async () => {
    // Order moves to PREPARING after the service read it as PENDING.
    const { db, service } = setup();
    const orig = db.order;
    const p = service.cancel('o1', 'u1', {} as any);
    orig.status = 'PREPARING';
    await expect(p).rejects.toThrow(BadRequestException);
    expect(db.stock.m1).toBe(3);
  });
});
