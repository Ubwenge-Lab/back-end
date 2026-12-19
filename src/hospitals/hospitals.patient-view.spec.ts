import { NotFoundException } from '@nestjs/common';
import { HospitalsService } from './hospitals.service';

const build = () => {
  const prisma: any = {
    hospital: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'h1', user: { email: 'a@b.rw' } }),
    },
    doctor: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {}, {}, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
};

const SECRET = [
  'userId',
  'platformBalance',
  'referralWebhookSecret',
  'licenseNumber',
  'rdbCertificate',
];

describe('patients get a safe view of hospitals and doctors', () => {
  it('list: approved hospitals only, with a field allow-list', async () => {
    const { svc, prisma } = build();
    await svc.findAll('PATIENT');
    const arg = prisma.hospital.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({ status: 'APPROVED' });
    for (const k of SECRET) expect(arg.select).not.toHaveProperty(k);
    expect(arg.select).toMatchObject({ id: true, name: true, address: true });
  });

  it('list: staff roles keep the full row', async () => {
    const { svc, prisma } = build();
    await svc.findAll('HOSPITAL_ADMIN');
    expect(prisma.hospital.findMany.mock.calls[0][0].select).toBeUndefined();
  });

  it('detail: patient gets the allow-list and a 404 for an unapproved hospital', async () => {
    const { svc, prisma } = build();
    await expect(svc.findOne('h1', 'PATIENT')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const arg = prisma.hospital.findFirst.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'h1', status: 'APPROVED' });
    for (const k of SECRET) expect(arg.select).not.toHaveProperty(k);
    expect(prisma.hospital.findUnique).not.toHaveBeenCalled();
  });

  it('doctors: patient select has no email, licence number, phone or signature', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findFirst.mockResolvedValue({ id: 'h1' });
    await svc.findDoctors('h1', undefined, undefined, {
      userId: 'u',
      role: 'PATIENT',
    });
    const sel = prisma.doctor.findMany.mock.calls[0][0].select;
    for (const k of ['licenseNumber', 'phone', 'signatureUrl', 'userId'])
      expect(sel).not.toHaveProperty(k);
    expect(JSON.stringify(sel.user)).not.toContain('email');
  });

  it('doctors: patient gets 404 for an unapproved hospital and no doctor query runs', async () => {
    const { svc, prisma } = build(); // findFirst resolves null = not approved
    await expect(
      svc.findDoctors('h1', undefined, undefined, { userId: 'u', role: 'PATIENT' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.hospital.findFirst.mock.calls[0][0].where).toEqual({
      id: 'h1',
      status: 'APPROVED',
    });
    expect(prisma.doctor.findMany).not.toHaveBeenCalled();
  });

  it('doctors: patient gets the list for an approved hospital', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findFirst.mockResolvedValue({ id: 'h1' });
    await svc.findDoctors('h1', undefined, undefined, { userId: 'u', role: 'PATIENT' });
    expect(prisma.doctor.findMany).toHaveBeenCalled();
  });
});
