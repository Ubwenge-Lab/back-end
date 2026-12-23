import { OrdersService } from './orders.service';

/** Fake order table: honours where/orderBy/take/cursor/skip like Prisma does. */
function setup(n: number) {
  const rows = Array.from({ length: n }, (_, i) => ({
    id: `o${String(i).padStart(4, '0')}`,
    patientId: 'pat1',
    status: i % 2 ? 'PENDING' : 'COMPLETED',
    createdAt: new Date(2026, 0, 1, 0, 0, n - i),
  })); // already newest first
  const prisma: any = {
    order: {
      findMany: jest.fn(async (args: any) => {
        let r = rows.filter(
          (x) =>
            x.patientId === args.where.patientId &&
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
              x.patientId === where.patientId &&
              (!where.status || x.status === where.status),
          ).length,
      ),
    },
  };
  const service = new OrdersService(
    prisma,
    { findByUserId: async () => ({ id: 'pat1' }) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { prisma, service, rows };
}

describe('OrdersService.findByPatient paging', () => {
  it('default call is capped at 100 and reports the total + next cursor', async () => {
    const { service } = setup(250);
    const page = await service.findByPatient('u1');
    expect(page.items).toHaveLength(100);
    expect(page.total).toBe(250);
    expect(page.nextCursor).toBe(page.items[99].id);
  });

  it('a small account is returned whole with no next cursor', async () => {
    const { service } = setup(12);
    const page = await service.findByPatient('u1');
    expect(page.items).toHaveLength(12);
    expect(page.total).toBe(12);
    expect(page.nextCursor).toBeNull();
  });

  it('walking the cursor returns every order exactly once, in order', async () => {
    const { service, rows } = setup(250);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.findByPatient('u1', undefined, {
        take: 60,
        cursor,
      });
      seen.push(...page.items.map((o: any) => o.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(5);
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('keeps the status filter, newest-first order with id tiebreak, and scopes to the patient', async () => {
    const { service, prisma } = setup(10);
    const page = await service.findByPatient('u1', 'PENDING');
    expect(page.total).toBe(5);
    const args = prisma.order.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ patientId: 'pat1', status: 'PENDING' });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(101);
  });
});
