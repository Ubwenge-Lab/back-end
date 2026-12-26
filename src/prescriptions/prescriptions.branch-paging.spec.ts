import { PrescriptionsService } from './prescriptions.service';

describe('PrescriptionsService.findByBranch paging', () => {
  function setup(n: number) {
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `p${String(i).padStart(4, '0')}`,
      branchId: 'b1',
    }));
    const prisma: any = {
      prescription: {
        findMany: jest.fn(async (args: any) => {
          let r = rows;
          if (args.cursor) {
            const at = r.findIndex((x) => x.id === args.cursor.id);
            r = at < 0 ? [] : r.slice(at + (args.skip ?? 0));
          }
          return r.slice(0, args.take);
        }),
        count: jest.fn(async () => rows.length),
      },
      branch: {
        findMany: jest.fn(async () => [{ id: 'b1', name: 'Main' }]),
      },
    };
    const staff: any = {
      findByUserId: async () => ({ branch: { id: 'b1' } }),
    };
    const service = new (PrescriptionsService as any)(
      prisma,
      {},
      {},
      {},
      { get: () => undefined },
      staff,
      {},
      {},
      {},
      {},
    ) as PrescriptionsService;
    return { prisma, service, rows };
  }

  it('caps at 100, reports total + next cursor, keeps branch {id,name}', async () => {
    const { service } = setup(230);
    const page = await service.findByBranch('u1', 'PENDING');
    expect(page.items).toHaveLength(100);
    expect(page.total).toBe(230);
    expect(page.nextCursor).toBe(page.items[99].id);
    expect(page.items[0].branch).toEqual({ id: 'b1', name: 'Main' });
  });

  it('walking the cursor yields every row once; orderBy has an id tiebreak', async () => {
    const { service, rows, prisma } = setup(230);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.findByBranch('u1', undefined, {
        take: 75,
        cursor,
      });
      seen.push(...page.items.map((r: any) => r.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(rows.map((r) => r.id));
    expect(prisma.prescription.findMany.mock.calls[0][0].orderBy).toEqual([
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
  });
});
