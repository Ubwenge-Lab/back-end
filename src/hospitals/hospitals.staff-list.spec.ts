import { HospitalsService } from './hospitals.service';

function build(rows: any[]) {
  const prisma: any = {
    hospital: {
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    hospitalStaff: { findMany: jest.fn().mockResolvedValue(rows) },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

const row = (id: string, hash: string | null) => ({
  id,
  userId: `u-${id}`,
  firstName: 'A',
  lastName: 'B',
  phone: null,
  department: null,
  status: 'ACTIVE',
  createdAt: new Date(0),
  tempPasswordHash: hash,
  user: { email: 'a@example.test', role: 'NURSE' },
});

describe('getHospitalStaff', () => {
  it('adds userId and hasTempPassword true/false without leaking the hash', async () => {
    const { svc, prisma } = build([row('s1', 'x-hash'), row('s2', null)]);
    const res: any[] = await svc.getHospitalStaff('h1', 'owner');
    expect(res[0]).toMatchObject({
      id: 's1',
      userId: 'u-s1',
      hasTempPassword: true,
    });
    expect(res[1]).toMatchObject({
      id: 's2',
      userId: 'u-s2',
      hasTempPassword: false,
    });
    for (const r of res) {
      expect(r).not.toHaveProperty('tempPasswordHash');
      expect(JSON.stringify(r)).not.toMatch(/hash|password"\s*:\s*"/i);
    }
    expect(
      prisma.hospitalStaff.findMany.mock.calls[0][0].select.userId,
    ).toBe(true);
  });
});
