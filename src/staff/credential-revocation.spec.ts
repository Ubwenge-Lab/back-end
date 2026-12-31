import { randomBytes } from 'crypto';
import { StaffService } from './staff.service';
import { BranchesService } from '../branches/branches.service';

/** Credential resend / first-login password change must revoke sessions. */
describe('credential paths revoke sessions', () => {
  const calls: any[] = [];
  const rec = (name: string) =>
    jest.fn((arg: any) => {
      calls.push({ name, arg });
      return Promise.resolve({});
    });
  const makePrisma = () => ({
    branch: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'b1',
        name: 'Br',
        pharmacy: { name: 'Ph' },
      }),
      findUnique: jest.fn(),
      update: rec('branch.update'),
    },
    staff: {
      findUnique: jest.fn(),
      update: rec('staff.update'),
    },
    user: { update: rec('user.update') },
    authSession: { deleteMany: rec('authSession.deleteMany') },
    $transaction: jest.fn((ops: any[]) => Promise.all(ops)),
  });
  const email: any = {
    sendStaffCredentials: jest.fn().mockResolvedValue(undefined),
    sendBranchCredentials: jest.fn().mockResolvedValue(undefined),
  };
  beforeEach(() => {
    calls.length = 0;
  });

  const expectRevoked = (userId: string) => {
    const u = calls.find((c) => c.name === 'user.update');
    expect(u.arg.where.id).toBe(userId);
    expect(u.arg.data.tokenVersion).toEqual({ increment: 1 });
    expect(u.arg.data.refreshToken).toBeNull();
    const s = calls.find((c) => c.name === 'authSession.deleteMany');
    expect(s.arg.where.userId).toBe(userId);
  };

  it('pharmacy staff resend bumps tokenVersion and deletes sessions', async () => {
    const prisma = makePrisma();
    prisma.staff.findUnique.mockResolvedValue({
      id: 's1',
      branchId: 'b1',
      userId: 'u-staff',
      user: { id: 'u-staff', email: 'a@b.test', role: 'PHARMACIST' },
    });
    const svc = new StaffService(prisma as any, email);
    await svc.resendCredentials('mgr', 's1');
    expectRevoked('u-staff');
  });

  it('branch manager resend bumps tokenVersion and deletes sessions', async () => {
    const prisma: any = makePrisma();
    prisma.branch.findUnique = jest.fn();
    const svc = new BranchesService(prisma, email, {} as any, {} as any);
    jest.spyOn(svc as any, 'validateBranchOwnership').mockResolvedValue({
      managerId: 'u-mgr',
      branchStatus: 'INVITED',
      branchManagerEmail: 'm@b.test',
      pharmacy: { name: 'Ph' },
    });
    await svc.resendCredentials('b1', 'hq');
    expectRevoked('u-mgr');
  });

  it('staff first-login password change revokes sessions too', async () => {
    const prisma = makePrisma();
    const temp = randomBytes(9).toString('hex');
    const bcrypt = await import('bcrypt');
    prisma.staff.findUnique.mockResolvedValue({
      id: 's1',
      tempPasswordHash: await bcrypt.hash(temp, 4),
      tempPasswordExpiry: new Date(Date.now() + 60_000),
    });
    const svc = new StaffService(prisma as any, email);
    const next = randomBytes(9).toString('hex') + 'Aa1!';
    await svc.changeStaffPassword('u-staff', {
      tempPassword: temp,
      newPassword: next,
      confirmPassword: next,
    });
    expectRevoked('u-staff');
  });
});
