import { OrdersService } from './orders.service';
import { encryptDeterministic } from '../common/utils/encryption.util';

describe('findByPharmacy patient phone', () => {
  it('returns the decrypted phone, scoped to the staff branch', async () => {
    const plain = '+250788123456';
    const findMany = jest.fn().mockResolvedValue([
      { id: 'o1', patient: { firstName: 'A', lastName: 'B', phone: encryptDeterministic(plain) } },
      { id: 'o2', patient: null },
    ]);
    const prisma: any = { order: { findMany, count: jest.fn().mockResolvedValue(2) } };
    const staffService: any = {
      findByUserId: async () => ({ branch: { id: 'b1', pharmacyId: 'ph1' } }),
    };
    const pharmacies: any = {
      findByUserId: async () => {
        throw new Error('no pharmacy');
      },
    };
    prisma.branch = { findFirst: async () => null };
    const service = new (OrdersService as any)(prisma, {}, pharmacies, {}, {}, staffService);
    const page = await service.findByPharmacy('u1', undefined);
    const out = page.items;
    expect(findMany.mock.calls[0][0].where).toEqual({ pharmacyId: 'ph1', branchId: 'b1' });
    expect(out[0].patient.phone).toBe(plain);
    expect(out[1].patient).toBeNull();
  });
});
