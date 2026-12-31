import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { AuthService } from './auth.service';

const hospital = { id: 'h1', name: 'City Hospital', userId: 'admin1' };
const dto: any = {
  email: 'n@example.test',
  firstName: 'Nia',
  lastName: 'Uwase',
  role: 'NURSE',
};

function build(opts: { sendResult?: boolean | Error; staff?: any } = {}) {
  const tx: any = {
    user: { create: jest.fn().mockResolvedValue({ id: 'u-new' }) },
    hospitalStaff: { create: jest.fn().mockResolvedValue({ id: 's-new' }) },
    doctor: { create: jest.fn() },
  };
  const prisma: any = {
    hospital: {
      findFirst: jest.fn(({ where }: any) =>
        Promise.resolve(where.userId === 'admin1' ? hospital : null),
      ),
    },
    hospitalDepartment: {
      findFirst: jest.fn(({ where }: any) =>
        Promise.resolve(
          where.id === 'd1' && where.hospitalId === 'h1'
            ? { name: 'Cardiology' }
            : null,
        ),
      ),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockReturnValue('user-update'),
    },
    authSession: { deleteMany: jest.fn().mockReturnValue('sessions-del') },
    hospitalStaff: {
      findUnique: jest.fn().mockResolvedValue(opts.staff ?? null),
      update: jest.fn().mockReturnValue('staff-update'),
    },
    $transaction: jest.fn(async (arg: any) =>
      typeof arg === 'function' ? arg(tx) : arg,
    ),
  };
  const send = jest.fn(async () => {
    if (opts.sendResult instanceof Error) throw opts.sendResult;
    return opts.sendResult ?? true;
  });
  const audit = { log: jest.fn() };
  const svc = new AuthService(
    prisma,
    {} as any,
    { get: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    { sendHospitalStaffCredentials: send } as any,
    audit as any,
    {} as any,
  );
  return { svc, prisma, tx, send, audit };
}

describe('onboardHospitalStaff', () => {
  it('returns emailSent true when the mail provider accepted the message', async () => {
    const { svc } = build({ sendResult: true });
    const res = await svc.onboardHospitalStaff('admin1', dto);
    expect(res).toEqual({
      message: 'Staff member onboarded successfully.',
      userId: 'u-new',
      staffId: 's-new',
      emailSent: true,
    });
  });

  it('returns emailSent false when email is not configured', async () => {
    const { svc } = build({ sendResult: false });
    expect((await svc.onboardHospitalStaff('admin1', dto)).emailSent).toBe(
      false,
    );
  });

  it('returns emailSent false (and still onboards) when sending throws', async () => {
    const { svc } = build({ sendResult: new Error('provider down') });
    const res = await svc.onboardHospitalStaff('admin1', dto);
    expect(res.emailSent).toBe(false);
    expect(res.userId).toBe('u-new');
    expect(JSON.stringify(res)).not.toMatch(/password/i);
  });

  it('rejects a caller who is not a hospital admin', async () => {
    const { svc } = build();
    await expect(svc.onboardHospitalStaff('someone', dto)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('assigns the department of the caller hospital', async () => {
    const { svc, tx } = build();
    await svc.onboardHospitalStaff('admin1', { ...dto, departmentId: 'd1' });
    expect(tx.hospitalStaff.create.mock.calls[0][0].data.department).toBe(
      'Cardiology',
    );
  });

  it('rejects a department that is not in the caller hospital', async () => {
    const { svc, tx } = build();
    await expect(
      svc.onboardHospitalStaff('admin1', { ...dto, departmentId: 'other' }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.user.create).not.toHaveBeenCalled();
  });
});

describe('resendHospitalStaffCredentials', () => {
  const pending = {
    id: 's1',
    userId: 'u1',
    hospitalId: 'h1',
    tempPasswordHash: 'x',
    user: { id: 'u1', email: 'n@example.test', role: 'NURSE' },
  };

  it('rotates the password, revokes sessions, audits, and reports emailSent', async () => {
    const { svc, prisma, send, audit } = build({ staff: pending });
    const res = await svc.resendHospitalStaffCredentials('admin1', 's1');
    expect(res).toEqual({
      message: 'Credentials resent successfully',
      emailSent: true,
    });
    const userUpdate = prisma.user.update.mock.calls[0][0];
    expect(userUpdate.data.tokenVersion).toEqual({ increment: 1 });
    expect(userUpdate.data.refreshToken).toBeNull();
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(send).toHaveBeenCalled();
    const auditArg = audit.log.mock.calls[0][0];
    expect(auditArg.action).toBe('HOSPITAL_STAFF_CREDENTIALS_RESENT');
    expect(JSON.stringify([res, auditArg])).not.toContain(
      (send.mock.calls[0] as any[])[1],
    );
  });

  it('reports emailSent false when sending fails', async () => {
    const { svc } = build({ staff: pending, sendResult: new Error('boom') });
    const res = await svc.resendHospitalStaffCredentials('admin1', 's1');
    expect(res.emailSent).toBe(false);
    expect(res.message).toMatch(/delivery failed/);
  });

  it('refuses staff of another hospital', async () => {
    const { svc, prisma } = build({
      staff: { ...pending, hospitalId: 'h2' },
    });
    await expect(
      svc.resendHospitalStaffCredentials('admin1', 's1'),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses a caller who is not a hospital admin', async () => {
    const { svc } = build({ staff: pending });
    await expect(
      svc.resendHospitalStaffCredentials('doctor9', 's1'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('refuses staff who already set a permanent password', async () => {
    const { svc } = build({ staff: { ...pending, tempPasswordHash: null } });
    await expect(
      svc.resendHospitalStaffCredentials('admin1', 's1'),
    ).rejects.toThrow(ConflictException);
  });
});
