import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { PharmaciesController } from './pharmacies.controller';
import { PharmaciesService } from './pharmacies.service';

const proto = PharmaciesController.prototype as any;

describe('public pharmacy locations', () => {
  it('guest route is @Public and throttled; the patient/admin route stays protected', () => {
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, proto.getPublicLocations),
    ).toBe(true);
    expect(
      Reflect.getMetadataKeys(proto.getPublicLocations).some((k: string) =>
        String(k).includes('THROTTLER'),
      ),
    ).toBe(true);
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, proto.getPharmacyLocations),
    ).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, proto.getPharmacyLocations)).toEqual(
      expect.arrayContaining(['PATIENT']),
    );
  });

  it('returns only public fields and filters to approved, active, located branches', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'b1',
        name: 'Kimironko',
        address: 'KG 1 Ave',
        phone: '+250788000000',
        latitude: -1.95,
        longitude: 30.1,
        operatingHours: {
          monday: { open: '00:00', close: '23:59' },
          tuesday: { open: '00:00', close: '23:59' },
          wednesday: { open: '00:00', close: '23:59' },
          thursday: { open: '00:00', close: '23:59' },
          friday: { open: '00:00', close: '23:59' },
          saturday: { open: '00:00', close: '23:59' },
          sunday: { open: '00:00', close: '23:59' },
        },
        pharmacy: { name: 'Pharma' },
      },
      {
        id: 'b2',
        name: 'NoHours',
        address: 'x',
        phone: '',
        latitude: -1.9,
        longitude: 30,
        operatingHours: null,
        pharmacy: { name: 'Pharma' },
      },
    ]);
    const svc = new PharmaciesService({ branch: { findMany } } as any, {} as any);
    const out: any[] = await svc.getPublicBranchLocations();

    const where = findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      isActive: true,
      branchStatus: 'APPROVED',
      latitude: { not: null },
      longitude: { not: null },
      pharmacy: { status: 'APPROVED' },
    });
    const sel = findMany.mock.calls[0][0].select;
    for (const bad of [
      'pharmacyLicense',
      'licenseUrl',
      'managerId',
      'branchManagerEmail',
      'tempPasswordHash',
      '_count',
    ]) {
      expect(sel).not.toHaveProperty(bad);
    }

    expect(out[0]).toEqual({
      id: 'b1',
      name: 'Pharma - Kimironko',
      address: 'KG 1 Ave',
      phone: '+250788000000',
      latitude: -1.95,
      longitude: 30.1,
      status: 'OPEN',
      hours: '00:00-23:59',
    });
    expect(out[1]).toMatchObject({ status: 'CLOSED', hours: null, phone: null });
    expect(Object.keys(out[0]).sort()).toEqual(
      [
        'address',
        'hours',
        'id',
        'latitude',
        'longitude',
        'name',
        'phone',
        'status',
      ].sort(),
    );
  });
});
