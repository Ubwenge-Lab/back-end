import { MedicationsController } from './medications.controller';
import { MedicationsService } from './medications.service';

describe('GET /medications/pharmacy/my-medications paging (opt-in)', () => {
  function setupService(n: number, branchId: string | null) {
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `m${String(i).padStart(4, '0')}`,
      name: `Drug ${String(i).padStart(4, '0')}`,
    }));
    const prisma: any = {
      medication: {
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
    };
    const service = new MedicationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
    );
    (service as any).resolvePharmacyAndBranch = async () => ({
      pharmacyId: 'ph1',
      branchId,
    });
    return { prisma, service, rows };
  }

  it('walks every row exactly once in name order, scoped to the branch', async () => {
    const { service, rows, prisma } = setupService(130, 'b1');
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.findByPharmacyUserIdPage('u1', {
        take: 50,
        cursor,
      });
      seen.push(...page.items.map((r: any) => r.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(rows.map((r) => r.id));
    const args = prisma.medication.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ branchId: 'b1' });
    expect(args.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
  });

  it('pharmacy owner is scoped to the pharmacy', async () => {
    const { service, prisma } = setupService(3, null);
    await service.findByPharmacyUserIdPage('u1', { take: 100 });
    expect(prisma.medication.findMany.mock.calls[0][0].where).toEqual({
      pharmacyId: 'ph1',
    });
  });

  it('controller: no limit/cursor keeps the legacy full-array path and sets no paging headers', async () => {
    const svc: any = {
      findByPharmacyUserId: jest.fn(async () => [{ id: 'a' }]),
      findByPharmacyUserIdPage: jest.fn(),
    };
    const ctrl = new MedicationsController(svc);
    const res: any = { setHeader: jest.fn() };
    const out = await ctrl.getMyMedications({ user: { sub: 'u1' } }, res);
    expect(out).toEqual([{ id: 'a' }]);
    expect(svc.findByPharmacyUserIdPage).not.toHaveBeenCalled();
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it('controller: limit opts in, sends headers and an array body', async () => {
    const svc: any = {
      findByPharmacyUserIdPage: jest.fn(async () => ({
        items: [{ id: 'a' }],
        total: 9,
        nextCursor: 'a',
      })),
    };
    const ctrl = new MedicationsController(svc);
    const res: any = { setHeader: jest.fn() };
    const out = await ctrl.getMyMedications({ user: { sub: 'u1' } }, res, '1');
    expect(out).toEqual([{ id: 'a' }]);
    expect(svc.findByPharmacyUserIdPage).toHaveBeenCalledWith('u1', {
      take: 1,
      cursor: undefined,
    });
    expect(res.setHeader).toHaveBeenCalledWith('X-Total-Count', '9');
    expect(res.setHeader).toHaveBeenCalledWith('X-Next-Cursor', 'a');
  });
});
