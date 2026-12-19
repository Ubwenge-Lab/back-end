import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StockTransfersService } from './stock-transfers.service';
import { CreateStockTransferDto } from './dto/create-stock-transfer.dto';

/**
 * In-memory fake prisma whose updateMany honours the conditional `where`
 * (status / quantity gte) and whose $transaction rolls back on throw, so the
 * tests fail if the service stops using conditional, atomic writes.
 */
function makeFake(initial: { meds: any[]; transfers: any[] }) {
  const db: any = {
    meds: initial.meds.map((m) => ({ ...m })),
    transfers: initial.transfers.map((t) => ({ ...t })),
  };
  const branches: any = {
    'user-A': { id: 'branch-A', pharmacyId: 'p' },
    'user-B': { id: 'branch-B', pharmacyId: 'p' },
    'branch-A': { id: 'branch-A', pharmacyId: 'p' },
    'branch-B': { id: 'branch-B', pharmacyId: 'p' },
  };
  let lock: Promise<unknown> = Promise.resolve();
  const client: any = {
    branch: {
      findUnique: async ({ where }: any) => branches[where.managerId ?? where.id] ?? null,
    },
    medication: {
      findUnique: async ({ where }: any) => db.meds.find((m: any) => m.id === where.id) ?? null,
      findFirst: async () => null,
      create: async () => ({}),
      update: async ({ where, data }: any) => {
        const m = db.meds.find((x: any) => x.id === where.id);
        if (data.quantity?.decrement != null) m.quantity -= data.quantity.decrement;
        if (data.quantity?.increment != null) m.quantity += data.quantity.increment;
        return m;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.meds.filter(
          (m: any) =>
            m.id === where.id &&
            (!where.branchId || m.branchId === where.branchId) &&
            (where.quantity?.gte == null || m.quantity >= where.quantity.gte),
        );
        for (const m of rows) {
          if (data.quantity?.decrement != null) m.quantity -= data.quantity.decrement;
        }
        return { count: rows.length };
      },
    },
    stockTransfer: {
      findUnique: async ({ where }: any) => db.transfers.find((t: any) => t.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const t = { id: `t${db.transfers.length + 1}`, ...data, items: [] };
        db.transfers.push(t);
        return t;
      },
      update: async ({ where, data }: any) => {
        const t = db.transfers.find((x: any) => x.id === where.id);
        Object.assign(t, data);
        return t;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.transfers.filter(
          (t: any) => t.id === where.id && (where.status == null || t.status === where.status),
        );
        for (const t of rows) Object.assign(t, data);
        return { count: rows.length };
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
  return { db, service: new StockTransfersService(client as any) };
}

const med = (qty: number) => ({ id: 'm1', name: 'M', chemicalName: 'c', branchId: 'branch-A', quantity: qty });
const transfer = (status: string, stockDeducted = false, qty = 5) => ({
  id: 't1', fromBranchId: 'branch-A', toBranchId: 'branch-B', status, stockDeducted,
  items: [{ id: 'i1', medicationId: 'm1', quantity: qty }],
});

describe('Stock transfer integrity', () => {
  describe('quantity validation', () => {
    const check = async (items: any[]) =>
      validate(plainToInstance(CreateStockTransferDto, { toBranchId: 'b', items }));

    it.each([-100, 0, 1.5, NaN, '5x'])('DTO rejects quantity %p', async (q) => {
      expect((await check([{ medicationId: 'm1', quantity: q }])).length).toBeGreaterThan(0);
    });
    it('DTO rejects empty items and accepts a positive integer', async () => {
      expect((await check([])).length).toBeGreaterThan(0);
      expect(await check([{ medicationId: 'm1', quantity: 3 }])).toHaveLength(0);
    });
    it.each([-100, 0, 1.5, NaN])('service guard rejects %p and changes nothing', async (q) => {
      const { db, service } = makeFake({ meds: [med(10)], transfers: [] });
      await expect(
        service.createTransfer('user-A', { toBranchId: 'branch-B', items: [{ medicationId: 'm1', quantity: q }] } as any),
      ).rejects.toThrow(BadRequestException);
      expect(db.meds[0].quantity).toBe(10);
      expect(db.transfers).toHaveLength(0);
    });
    it('service guard rejects empty items', async () => {
      const { service } = makeFake({ meds: [med(10)], transfers: [] });
      await expect(
        service.createTransfer('user-A', { toBranchId: 'branch-B', items: [] } as any),
      ).rejects.toThrow(BadRequestException);
    });
    it('SHIPPED with a legacy negative-quantity row cannot inflate stock', async () => {
      const { db, service } = makeFake({ meds: [med(10)], transfers: [transfer('APPROVED', false, -100)] });
      await expect(service.updateTransferStatus('user-A', 't1', { status: 'SHIPPED' } as any)).rejects.toThrow(BadRequestException);
      expect(db.meds[0].quantity).toBe(10);
      expect(db.transfers[0].status).toBe('APPROVED');
    });
  });

  describe('atomic state transitions', () => {
    it('concurrent SHIPPED deducts exactly once', async () => {
      const { db, service } = makeFake({ meds: [med(10)], transfers: [transfer('APPROVED')] });
      const r = await Promise.allSettled([
        service.updateTransferStatus('user-A', 't1', { status: 'SHIPPED' } as any),
        service.updateTransferStatus('user-A', 't1', { status: 'SHIPPED' } as any),
      ]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(db.meds[0].quantity).toBe(5);
    });
    it('shipping never drives stock negative when stock was sold meanwhile', async () => {
      const { db, service } = makeFake({ meds: [med(2)], transfers: [transfer('APPROVED')] });
      await expect(service.updateTransferStatus('user-A', 't1', { status: 'SHIPPED' } as any)).rejects.toThrow(BadRequestException);
      expect(db.meds[0].quantity).toBe(2);
      expect(db.transfers[0].status).toBe('APPROVED');
    });
    it('concurrent REJECTED restores sender stock exactly once', async () => {
      const { db, service } = makeFake({ meds: [med(5)], transfers: [transfer('APPROVED', true)] });
      const r = await Promise.allSettled([
        service.updateTransferStatus('user-B', 't1', { status: 'REJECTED' } as any),
        service.updateTransferStatus('user-B', 't1', { status: 'REJECTED' } as any),
      ]);
      expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(db.meds[0].quantity).toBe(10);
    });
  });
});
