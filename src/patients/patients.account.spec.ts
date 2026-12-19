import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PatientsService } from './patients.service';

function build(
  opts: {
    user?: any;
    patient?: any;
  } = {},
) {
  const prisma: any = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.user === undefined ? null : opts.user),
      update: jest.fn().mockResolvedValue({}),
    },
    patient: {
      findUnique: jest.fn().mockResolvedValue(opts.patient ?? null),
      update: jest.fn().mockResolvedValue({}),
    },
    notification: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    phoneOtp: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    orderIdempotencyKey: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentIdempotencyKey: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    scanIdempotencyKey: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    cartItem: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    appointment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  };
  const svc = new (PatientsService as any)(prisma, {});
  return { svc: svc as PatientsService, prisma };
}

const account = {
  id: 'u1',
  email: 'aline@example.com',
  firstName: 'Aline',
  lastName: 'Uwase',
  createdAt: new Date(),
};
const patientExport = {
  mrn: 'MRN-1',
  firstName: 'Aline',
  appointments: [],
  orders: [],
  invoices: [],
  prescriptions: [],
  hospitalRegistrations: [],
};

describe('patient data export', () => {
  it('returns the account and profile without credential fields in the query', async () => {
    const { svc, prisma } = build({ user: account, patient: patientExport });

    const out = await svc.exportMyData('u1');

    expect(out).toMatchObject({
      formatVersion: 1,
      account,
      profile: patientExport,
    });
    expect(out.exportedAt).toEqual(expect.any(String));
    const userSelect = prisma.user.findUnique.mock.calls[0][0].select;
    expect(userSelect).not.toHaveProperty('password');
    expect(userSelect).not.toHaveProperty('refreshToken');
    expect(userSelect).not.toHaveProperty('verificationCode');
  });

  it('throws NotFound when the account is gone', async () => {
    const { svc } = build({ user: null });
    await expect(svc.exportMyData('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('patient account deletion', () => {
  it('revokes sign-in and erases identity in one transaction', async () => {
    const { svc, prisma } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
    });

    const out = await svc.deleteMyAccount('u1', 'not needed any more');

    expect(out).toMatchObject({ deleted: true, anonymized: true });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const userData = prisma.user.update.mock.calls[0][0].data;
    expect(userData).toMatchObject({
      email: 'deleted-u1@deleted.evuze.invalid',
      password: '!deleted-account',
      firstName: null,
      lastName: null,
      phone: null,
      isActive: false,
      isVerified: false,
      refreshToken: null,
      tokenVersion: { increment: 1 },
    });
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prisma.phoneOtp.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
    expect(prisma.cartItem.deleteMany).toHaveBeenCalledWith({
      where: { patientId: 'p1' },
    });
    const apptWhere = prisma.appointment.updateMany.mock.calls[0][0].where;
    expect(apptWhere).toMatchObject({ patientId: 'p1', status: 'SCHEDULED' });
    expect(apptWhere.date.gte).toBeInstanceOf(Date);
    expect(prisma.patient.update.mock.calls[0][0].data).toMatchObject({
      firstName: 'Deleted',
      lastName: 'Patient',
      phone: '',
      nationalId: null,
      gender: null,
      address: null,
      insuranceCoverage: 0,
    });
  });

  it('still deletes the account when there is no patient profile row', async () => {
    const { svc, prisma } = build({
      user: { id: 'u1', role: 'PATIENT', patient: null },
    });

    await svc.deleteMyAccount('u1');

    expect(prisma.user.update).toHaveBeenCalled();
    expect(prisma.patient.update).not.toHaveBeenCalled();
    expect(prisma.cartItem.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses non-patient roles and unknown users', async () => {
    const doctor = build({ user: { id: 'd1', role: 'DOCTOR', patient: null } });
    await expect(doctor.svc.deleteMyAccount('d1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(doctor.prisma.$transaction).not.toHaveBeenCalled();

    const ghost = build({ user: null });
    await expect(ghost.svc.deleteMyAccount('nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
