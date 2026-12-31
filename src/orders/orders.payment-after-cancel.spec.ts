import { OrdersService } from './orders.service';

/**
 * A payment completing after cancellation must not revive the order: its stock
 * was already restored, so reviving it would let the pharmacy fulfil stock that
 * has been released (oversell).
 */
function setup(order: any) {
  const db = { order: { id: 'o1', ...order } };
  const client: any = {
    order: {
      findUnique: async () => ({ ...db.order, orderItems: [] }),
      findUniqueOrThrow: async () => ({ ...db.order }),
      updateMany: async ({ where, data }: any) => {
        const o = db.order;
        const ok =
          o.id === where.id &&
          o.status !== where.status.not &&
          o.paymentStatus !== where.paymentStatus.not;
        if (ok) Object.assign(o, data);
        return { count: ok ? 1 : 0 };
      },
    },
    $transaction: async (fn: any) => fn(client),
  };
  const service = new OrdersService(client, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { db, service };
}

describe('handlePaymentSuccess vs cancellation', () => {
  it('moves a normal unpaid order to PENDING / COMPLETED', async () => {
    const { db, service } = setup({ status: 'PENDING', paymentStatus: 'PENDING' });
    await service.handlePaymentSuccess('o1');
    expect(db.order).toMatchObject({ status: 'PENDING', paymentStatus: 'COMPLETED' });
  });

  it('a late payment does NOT revive a CANCELLED order', async () => {
    const { db, service } = setup({ status: 'CANCELLED', paymentStatus: 'PENDING' });
    const r = await service.handlePaymentSuccess('o1');
    expect(db.order.status).toBe('CANCELLED');
    expect(db.order.paymentStatus).toBe('PENDING');
    expect(r.status).toBe('CANCELLED');
  });

  it('is idempotent for an already-paid order', async () => {
    const { db, service } = setup({ status: 'ACCEPTED', paymentStatus: 'COMPLETED' });
    await service.handlePaymentSuccess('o1');
    expect(db.order.status).toBe('ACCEPTED'); // not reset to PENDING
  });
});
