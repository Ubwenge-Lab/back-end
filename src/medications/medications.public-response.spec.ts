import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { MedicationsService } from './medications.service';
import { MedicationsController } from './medications.controller';
import { PharmaciesService } from '../pharmacies/pharmacies.service';
import { forbiddenKeys } from '../common/testing/deep-keys';

const row = (over: any = {}) => ({
  id: 'm1',
  name: 'Amoxicillin',
  chemicalName: 'amoxicillin',
  description: 'd',
  category: 'Antibiotic',
  price: 500,
  quantity: 12,
  requiresPrescription: true,
  imageUrl: null,
  pharmacyId: 'p1',
  branchId: 'b1',
  manufacturer: 'Acme',
  lowStockThreshold: 10,
  batchNumber: 'B-1',
  expiryDate: new Date(),
  createdAt: new Date(),
  updatedAt: new Date(),
  pharmacy: {
    id: 'p1',
    name: 'P',
    address: 'a',
    phone: '1',
    latitude: 1,
    longitude: 2,
    status: 'APPROVED',
    // leaked by a mis-shaped query: must never survive the projection
    pharmacyLicense: 'LIC',
    user: { email: 'x@y.z' },
  },
  branch: {
    id: 'b1',
    name: 'B',
    address: 'a',
    latitude: 1,
    longitude: 2,
    isActive: true,
    branchManagerEmail: 'm@y.z',
    tempPasswordHash: 'h',
    tempPasswordExpiry: new Date(),
    pharmacyLicense: 'LIC',
  },
  ...over,
});

function make(findMany: any, findUnique: any, ctx?: any) {
  const prisma: any = {
    medication: { findMany, findUnique },
    branch: { findUnique: jest.fn() },
  };
  const svc = new MedicationsService(prisma, {} as any, {} as any, {} as any);
  jest.spyOn(svc, 'resolvePharmacyAndBranch').mockImplementation(async () => {
    if (!ctx) throw new Error('forbidden');
    return ctx;
  });
  return { svc, prisma };
}

describe('GET /medications/search (public)', () => {
  it('uses select (never include) and returns no forbidden keys, anonymous gets inStock only', async () => {
    const findMany = jest.fn().mockResolvedValue([row()]);
    const { svc } = make(findMany, jest.fn());
    const out = await svc.searchPublic({ query: 'amox' } as any, null);
    const args = findMany.mock.calls[0][0];
    expect(args.select).toBeDefined();
    expect(args.include).toBeUndefined();
    expect(forbiddenKeys(out)).toEqual([]);
    expect(out[0]).not.toHaveProperty('quantity');
    expect(out[0]).not.toHaveProperty('batchNumber');
    expect(out[0]).not.toHaveProperty('expiryDate');
    expect(out[0]).toMatchObject({
      inStock: true,
      name: 'Amoxicillin',
      price: 500,
    });
  });

  it('signed-in callers also get quantity', async () => {
    const { svc } = make(jest.fn().mockResolvedValue([row()]), jest.fn());
    const out: any = await svc.searchPublic({} as any, { sub: 'u1' });
    expect(out[0].quantity).toBe(12);
  });

  it('keeps the in-stock / approved / active-branch filters', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const { svc } = make(findMany, jest.fn());
    await svc.searchPublic({ query: 'x' } as any, null);
    const where = findMany.mock.calls[0][0].where;
    expect(where.quantity).toEqual({ gt: 0 });
    expect(where.pharmacy).toEqual({ status: 'APPROVED' });
    expect(where.branch).toEqual({ isActive: true });
  });
});

describe('GET /medications/:id', () => {
  it('anonymous: public projection, no forbidden keys, no stock internals', async () => {
    const { svc } = make(jest.fn(), jest.fn().mockResolvedValue(row()));
    const out: any = await svc.findDetailForViewer('m1', null);
    expect(forbiddenKeys(out)).toEqual([]);
    for (const k of [
      'quantity',
      'batchNumber',
      'expiryDate',
      'lowStockThreshold',
      'createdAt',
    ]) {
      expect(out).not.toHaveProperty(k);
    }
    expect(out.inStock).toBe(true);
  });

  it('anonymous: 404 for an unapproved pharmacy or inactive branch', async () => {
    const { svc } = make(
      jest.fn(),
      jest
        .fn()
        .mockResolvedValue(
          row({ pharmacy: { ...row().pharmacy, status: 'PENDING' } }),
        ),
    );
    await expect(svc.findDetailForViewer('m1', null)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('owning branch manager gets stock-management fields (edit page), still no secrets', async () => {
    const { svc } = make(jest.fn(), jest.fn().mockResolvedValue(row()), {
      pharmacyId: 'p1',
      branchId: 'b1',
      isStaffOrManager: true,
    });
    const out: any = await svc.findDetailForViewer('m1', {
      sub: 'u',
      role: 'BRANCH_MANAGER',
    });
    expect(out.quantity).toBe(12);
    expect(out.batchNumber).toBe('B-1');
    expect(out.lowStockThreshold).toBe(10);
  });

  it('a manager of ANOTHER branch or pharmacy gets the public view only', async () => {
    const mk = (ctx: any) =>
      make(jest.fn(), jest.fn().mockResolvedValue(row()), ctx).svc;
    for (const ctx of [
      { pharmacyId: 'p1', branchId: 'other', isStaffOrManager: true },
      { pharmacyId: 'p2', branchId: null, isStaffOrManager: false },
    ]) {
      const out: any = await mk(ctx).findDetailForViewer('m1', {
        sub: 'u',
        role: 'BRANCH_MANAGER',
      });
      expect(out).not.toHaveProperty('batchNumber');
      expect(out).not.toHaveProperty('lowStockThreshold');
    }
  });

  it('a patient token never gets the management view', async () => {
    const { svc } = make(jest.fn(), jest.fn().mockResolvedValue(row()), {
      pharmacyId: 'p1',
      branchId: null,
      isStaffOrManager: false,
    });
    const out: any = await svc.findDetailForViewer('m1', {
      sub: 'u',
      role: 'PATIENT',
    });
    expect(out).not.toHaveProperty('batchNumber');
  });

  it('the stored query selects only allow-listed columns (no include, no User relation)', async () => {
    const findUnique = jest.fn().mockResolvedValue(row());
    const { svc } = make(jest.fn(), findUnique);
    await svc.findDetailForViewer('m1', null);
    const a = findUnique.mock.calls[0][0];
    expect(a.include).toBeUndefined();
    expect(JSON.stringify(a.select)).not.toMatch(
      /license|email|password|hash|user|manager/i,
    );
  });
});

describe('route wiring', () => {
  it('both public medication reads resolve the optional viewer and are throttled', () => {
    const proto = MedicationsController.prototype as any;
    for (const fn of ['search', 'getMedicationById']) {
      expect(Reflect.getMetadata('__guards__', proto[fn])).toBeDefined();
      expect(
        Reflect.getMetadataKeys(proto[fn]).some((k: string) =>
          String(k).includes('THROTTLER'),
        ),
      ).toBe(true);
    }
  });
});

describe('GET /pharmacies (public)', () => {
  it('selects an allow-list; no licence/registration/owner fields', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([
        {
          id: 'p',
          name: 'n',
          address: 'a',
          phone: '1',
          latitude: 1,
          longitude: 2,
          operatingHours: null,
          logoUrl: null,
          status: 'APPROVED',
          isLocationVerified: true,
          _count: { medications: 3 },
        },
      ]);
    const svc = new PharmaciesService(
      { pharmacy: { findMany } } as any,
      {} as any,
    );
    const out = await svc.getApprovedPharmacies();
    const a = findMany.mock.calls[0][0];
    expect(a.include).toBeUndefined();
    const keys = Object.keys(a.select);
    expect(keys).toEqual(
      expect.arrayContaining([
        'id',
        'name',
        'address',
        'phone',
        'latitude',
        'longitude',
      ]),
    );
    for (const bad of [
      'pharmacyLicense',
      'rdbCertificate',
      'businessRegistration',
      'userId',
      'user',
      'rejectionReason',
      'representativeName',
      'branches',
    ]) {
      expect(keys).not.toContain(bad);
    }
    expect(forbiddenKeys(a.select)).toEqual([]);
    expect(forbiddenKeys(out)).toEqual([]);
  });
});
