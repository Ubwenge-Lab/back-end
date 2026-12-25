import { OrdersService } from './orders.service';
import { encryptDeterministic } from '../common/utils/encryption.util';

/** Fake order table honouring where/orderBy/take/cursor/skip like Prisma does. */
function setup(n: number, branchId: string | undefined = 'b1') {
  const phone = encryptDeterministic('+250788123456');
  const rows = Array.from({ length: n }, (_, i) => ({
    id: `o${String(i).padStart(4, '0')}`,
    pharmacyId: 'ph1',
    branchId: 'b1',
    status: i % 2 ? 'PENDING' : 'COMPLETED',
    patient: { firstName: 'A', lastName: 'B', phone },
  })); // already newest first
  const prisma: any = {
    branch: { findFirst: async () => null },
    order: {
      findMany: jest.fn(async (args: any) => {
        let r = rows.filter(
          (x) =>
            x.pharmacyId === args.where.pharmacyId &&
            (!args.where.branchId || x.branchId === args.where.branchId) &&
            (!args.where.status || x.status === args.where.status),
        );
        if (args.cursor) {
          const at = r.findIndex((x) => x.id === args.cursor.id);
          r = at < 0 ? [] : r.slice(at + (args.skip ?? 0));
        }
        return r.slice(0, args.take);
      }),
      count: jest.fn(
        async ({ where }: any) =>
          rows.filter(
            (x) =>
              x.pharmacyId === where.pharmacyId &&
              (!where.status || x.status === where.status),
          ).length,
      ),
      groupBy: jest.fn(async () => [
        { status: 'PENDING', _count: { _all: 3 } },
        { status: 'COMPLETED', _count: { _all: 4 } },
      ]),
    },
  };
  const pharmacies: any = {
    findByUserId: async () => {
      throw new Error('not owner');
    },
  };
  const staff: any = {
    findByUserId: async () => ({ branch: { id: branchId, pharmacyId: 'ph1' } }),
  };
  const service = new (OrdersService as any)(
    prisma,
    { findByUserId: async () => ({ id: 'pat1' }) },
    pharmacies,
    {},
    {},
    staff,
  ) as OrdersService;
  return { prisma, service, rows };
}

describe('OrdersService.findByPharmacy paging', () => {
  it('default call is capped at 100 with total and next cursor, phone still decrypted', async () => {
    const { service } = setup(250);
    const page = await service.findByPharmacy('u1');
    expect(page.items).toHaveLength(100);
    expect(page.total).toBe(250);
    expect(page.nextCursor).toBe(page.items[99].id);
    expect(page.items[0].patient.phone).toBe('+250788123456');
  });

  it('small branch is returned whole, no next cursor', async () => {
    const { service } = setup(7);
    const page = await service.findByPharmacy('u1');
    expect(page.items).toHaveLength(7);
    expect(page.nextCursor).toBeNull();
  });

  it('walking the cursor yields every order once, in the original order', async () => {
    const { service, rows } = setup(250);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.findByPharmacy('u1', undefined, {
        take: 60,
        cursor,
      });
      seen.push(...page.items.map((o: any) => o.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('keeps scope + status filter and id tiebreak ordering', async () => {
    const { service, prisma } = setup(10);
    await service.findByPharmacy('u1', 'PENDING');
    const args = prisma.order.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      pharmacyId: 'ph1',
      branchId: 'b1',
      status: 'PENDING',
    });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(101);
  });
});

describe('OrdersService.summaryForPatient', () => {
  it('returns every status (zero-filled), a total, and queries only by the patient id', async () => {
    const { service, prisma } = setup(1);
    const out = await service.summaryForPatient('u1');
    expect(out.total).toBe(7);
    expect(out.byStatus).toEqual({
      PENDING: 3,
      ACCEPTED: 0,
      PREPARING: 0,
      OUT_FOR_DELIVERY: 0,
      READY_FOR_PICKUP: 0,
      DELIVERED: 0,
      COMPLETED: 4,
      CANCELLED: 0,
    });
    expect(prisma.order.groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { patientId: 'pat1' },
      _count: { _all: true },
    });
  });
});

import { OrdersController } from './orders.controller';
import { NotificationsController } from '../notifications/notifications.controller';

describe('summary / unread-count controllers', () => {
  it('orders summary is no-store and patient scoped', async () => {
    const svc: any = {
      summaryForPatient: jest.fn(async () => ({ total: 0, byStatus: {} })),
    };
    const res: any = { setHeader: jest.fn() };
    await new OrdersController(svc).getMyOrdersSummary(
      { user: { sub: 'u1' } },
      res,
    );
    expect(svc.summaryForPatient).toHaveBeenCalledWith('u1');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store',
    );
  });

  it('notifications unread-count is no-store and user scoped', async () => {
    const svc: any = { unreadCount: jest.fn(async () => ({ unread: 2 })) };
    const res: any = { setHeader: jest.fn() };
    const out = await new NotificationsController(svc, {} as any, {} as any).getUnreadCount(
      { user: { sub: 'u9' } },
      res,
    );
    expect(out).toEqual({ unread: 2 });
    expect(svc.unreadCount).toHaveBeenCalledWith('u9');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store',
    );
  });
});
