import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { InventoryService } from './inventory.service';

/** In-memory fake that honours where / conditional updateMany semantics. */
function makeFake() {
  const t: any = {
    hospitals: [
      { id: 'hA', userId: 'adminA' },
      { id: 'hB', userId: 'adminB' },
    ],
    consumables: [
      { id: 'cA', hospitalId: 'hA', itemName: 'Gloves', quantity: 10 },
      { id: 'cB', hospitalId: 'hB', itemName: 'Syringes', quantity: 10 },
    ],
    drugs: [{ drugId: 'd1', hospitalId: 'hA', quantity: 5, drug: { genericName: 'Amox' } }],
    meds: [
      { id: 'mA', branchId: 'brA', name: 'Paracetamol', quantity: 10 },
      { id: 'mB', branchId: 'brB', name: 'Ibuprofen', quantity: 10 },
    ],
    branches: [{ id: 'brA', managerId: 'mgrA' }],
    staff: [{ userId: 'pharmA', branchId: 'brA' }],
    logs: [] as any[],
  };
  const match = (row: any, w: any) =>
    Object.entries(w).every(([k, v]: any) =>
      v && typeof v === 'object' && 'gte' in v ? row[k] >= v.gte : row[k] === v,
    );
  const model = (rows: any[]) => ({
    findFirst: async ({ where }: any) => rows.find((r) => match(r, where)) ?? null,
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => (r.quantity -= data.quantity.decrement));
      return { count: hit.length };
    },
  });
  const prisma: any = {
    hospital: { findUnique: async ({ where }: any) => t.hospitals.find((h: any) => h.userId === where.userId) ?? null },
    branch: { findUnique: async ({ where }: any) => t.branches.find((b: any) => b.managerId === where.managerId) ?? null },
    staff: { findUnique: async ({ where }: any) => t.staff.find((s: any) => s.userId === where.userId) ?? null },
    hospitalConsumableStock: {
      ...model(t.consumables),
      findUnique: async ({ where }: any) => t.consumables.find((r: any) => r.id === where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const hit = t.consumables.filter((r: any) => match(r, where));
        hit.forEach((r: any) => {
          if (data.quantity?.decrement !== undefined) r.quantity -= data.quantity.decrement;
          else r.quantity = data.quantity;
        });
        return { count: hit.length };
      },
    },
    hospitalDrugStock: model(t.drugs),
    medication: model(t.meds),
    disposalLog: { create: async ({ data }: any) => { t.logs.push(data); return data; } },
    $transaction: async (fn: any) => fn(prisma),
  };
  return { t, prisma };
}

describe('InventoryService tenant scoping + atomic disposal', () => {
  let t: any;
  let svc: InventoryService;
  beforeEach(() => {
    const f = makeFake();
    t = f.t;
    svc = new InventoryService(f.prisma);
  });
  const base = { itemName: 'client-supplied-name', quantity: 3, method: 'INCINERATION' };

  it('lets a hospital admin dispose their own consumable and takes the name from the DB', async () => {
    await svc.logDisposal({ ...base, itemId: 'cA', itemType: 'Hospital Consumable' } as any, { sub: 'adminA', role: 'HOSPITAL_ADMIN' });
    expect(t.consumables[0].quantity).toBe(7);
    expect(t.logs[0].itemName).toBe('Gloves');
    expect(t.logs[0].authorizedBy).toBe('adminA');
  });

  it("cannot dispose another hospital's consumable (404, untouched)", async () => {
    await expect(
      svc.logDisposal({ ...base, itemId: 'cB', itemType: 'Hospital Consumable' } as any, { sub: 'adminA', role: 'HOSPITAL_ADMIN' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.consumables[1].quantity).toBe(10);
    expect(t.logs).toHaveLength(0);
  });

  it("cannot dispose another branch's medication", async () => {
    await expect(
      svc.logDisposal({ ...base, itemId: 'mB', itemType: 'Pharmacy Medication' } as any, { sub: 'pharmA', role: 'PHARMACIST' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.meds[1].quantity).toBe(10);
  });

  it('a branch manager can dispose their own branch medication', async () => {
    await svc.logDisposal({ ...base, itemId: 'mA', itemType: 'Pharmacy Medication' } as any, { sub: 'mgrA', role: 'BRANCH_MANAGER' });
    expect(t.meds[0].quantity).toBe(7);
  });

  it('hospital staff cannot dispose pharmacy stock and vice versa', async () => {
    await expect(
      svc.logDisposal({ ...base, itemId: 'mA', itemType: 'Pharmacy Medication' } as any, { sub: 'adminA', role: 'HOSPITAL_ADMIN' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      svc.logDisposal({ ...base, itemId: 'cA', itemType: 'Hospital Consumable' } as any, { sub: 'pharmA', role: 'PHARMACIST' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('hospital drug disposal is bound to the caller hospital, ignoring any dto.hospitalId', async () => {
    await expect(
      svc.logDisposal({ ...base, itemId: 'd1', itemType: 'Hospital Drug', hospitalId: 'hA' } as any, { sub: 'adminB', role: 'HOSPITAL_ADMIN' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.drugs[0].quantity).toBe(5);
  });

  it('cannot over-dispose: concurrent requests cannot drive stock negative', async () => {
    const dto = { ...base, quantity: 6, itemId: 'cA', itemType: 'Hospital Consumable' } as any;
    const user = { sub: 'adminA', role: 'HOSPITAL_ADMIN' };
    const results = await Promise.allSettled([svc.logDisposal(dto, user), svc.logDisposal(dto, user)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BadRequestException);
    expect(t.consumables[0].quantity).toBe(4);
    expect(t.logs).toHaveLength(1);
  });

  it('adjustStockManually is tenant-scoped', async () => {
    await expect(svc.adjustStockManually({ sub: 'adminA', role: 'HOSPITAL_ADMIN' }, 'cB', 99, 'x')).rejects.toBeInstanceOf(NotFoundException);
    expect(t.consumables[1].quantity).toBe(10);
    await svc.adjustStockManually({ sub: 'adminA', role: 'HOSPITAL_ADMIN' }, 'cA', 99, 'recount');
    expect(t.consumables[0].quantity).toBe(99);
  });

  it('rejects roles with no tenant', async () => {
    await expect(
      svc.logDisposal({ ...base, itemId: 'cA', itemType: 'Hospital Consumable' } as any, { sub: 'x', role: 'PATIENT' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
