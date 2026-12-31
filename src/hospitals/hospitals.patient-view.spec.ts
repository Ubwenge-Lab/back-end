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

  it('list: doctors and admins get the staff allow-list, never secrets', async () => {
    const { svc, prisma } = build();
    await svc.findAll('DOCTOR', 'u1');
    const sel = prisma.hospital.findMany.mock.calls[0][0].select;
    for (const k of SECRET) expect(sel).not.toHaveProperty(k);
    expect(sel).not.toHaveProperty('referralWebhookUrl');
    expect(sel).toMatchObject({ id: true, name: true });
    expect(prisma.hospital.findUnique).not.toHaveBeenCalled();
  });

  it('list: a hospital admin keeps the full row of their OWN hospital only', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findMany.mockResolvedValue([
      { id: 'h1', name: 'A' },
      { id: 'h2', name: 'B' },
    ]);
    prisma.hospital.findUnique.mockResolvedValue({
      id: 'h1',
      name: 'A',
      referralWebhookSecret: 's',
    });
    const out: any[] = await svc.findAll('HOSPITAL_ADMIN', 'u1');
    expect(prisma.hospital.findUnique.mock.calls[0][0].where).toEqual({
      userId: 'u1',
    });
    expect(out[0].referralWebhookSecret).toBe('s');
    expect(out[1]).toEqual({ id: 'h2', name: 'B' });
  });

  it('list: super admin keeps full rows', async () => {
    const { svc, prisma } = build();
    await svc.findAll('SUPER_ADMIN', 'u1');
    expect(prisma.hospital.findMany.mock.calls[0][0].select).toBeUndefined();
  });

  const full = {
    id: 'h2',
    userId: 'owner',
    name: 'B',
    address: 'x',
    phone: 'p',
    referralWebhookSecret: 'secret',
    platformBalance: 5,
    rdbCertificate: 'doc',
    licenseNumber: 'L1',
    user: { email: 'o@b.rw' },
  };

  it('detail: a doctor or foreign admin gets directory fields only', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findUnique.mockResolvedValue(full);
    for (const [role, uid] of [
      ['DOCTOR', 'doc'],
      ['HOSPITAL_ADMIN', 'other-admin'],
    ]) {
      const out: any = await svc.findOne('h2', role, uid);
      expect(out.name).toBe('B');
      for (const k of SECRET) expect(out).not.toHaveProperty(k);
      expect(out).not.toHaveProperty('referralWebhookSecret');
    }
  });

  it('detail: the owning admin and super admin keep the full row', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findUnique.mockResolvedValue(full);
    const own: any = await svc.findOne('h2', 'HOSPITAL_ADMIN', 'owner');
    expect(own.referralWebhookSecret).toBe('secret');
    const sa: any = await svc.findOne('h2', 'SUPER_ADMIN', 'x');
    expect(sa.platformBalance).toBe(5);
    expect(sa.email).toBe('o@b.rw');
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
      svc.findDoctors('h1', undefined, undefined, {
        userId: 'u',
        role: 'PATIENT',
      }),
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
    await svc.findDoctors('h1', undefined, undefined, {
      userId: 'u',
      role: 'PATIENT',
    });
    expect(prisma.doctor.findMany).toHaveBeenCalled();
  });
});
