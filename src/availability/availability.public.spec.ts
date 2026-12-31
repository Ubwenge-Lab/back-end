import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { AvailabilityController } from './availability.controller';
import { AvailabilityService, toPublicRow } from './availability.service';

const proto = AvailabilityController.prototype as any;
const isPublic = (name: string) =>
  Reflect.getMetadata(IS_PUBLIC_KEY, proto[name]) === true;

describe('guest availability route', () => {
  it('only the guest search is public; everything else still needs a patient login', () => {
    expect(isPublic('findNearbyPublic')).toBe(true);
    for (const name of ['findNearby', 'deliveryQuote', 'updateLocation']) {
      expect(isPublic(name)).toBe(false);
      expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toBeDefined();
    }
  });

  it('strips exact stock and expiry, keeps only inStock', () => {
    const row = {
      name: 'Amoxicillin',
      price: 900,
      quantity: 120,
      expiryDate: new Date(),
      distanceKm: 1.2,
    };
    const out = toPublicRow(row) as any;
    expect(out).toEqual({
      name: 'Amoxicillin',
      price: 900,
      distanceKm: 1.2,
      inStock: true,
    });
    expect('quantity' in out).toBe(false);
    expect('expiryDate' in out).toBe(false);
  });

  it('clamps radius and limit and never writes anything', async () => {
    const prisma: any = {
      medication: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new AvailabilityService(prisma);
    const spy = jest.spyOn(svc, 'findNearby');
    await svc.findNearbyPublic({
      q: 'x1',
      lat: -1.9,
      lng: 30,
      radius: 500,
      limit: 500,
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ radius: 20, limit: 20 }),
    );
    expect(Object.keys(prisma)).toEqual(['medication']);
  });
});
