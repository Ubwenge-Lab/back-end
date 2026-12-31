import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { HospitalsController } from './hospitals.controller';
import { HospitalsService } from './hospitals.service';

const patient = { userId: 'u1', role: 'PATIENT' };

function build(
  opts: { approved?: boolean; config?: any; doctors?: any[] } = {},
) {
  const prisma: any = {
    hospital: {
      findFirst: jest
        .fn()
        .mockResolvedValue(opts.approved === false ? null : { id: 'h1' }),
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    hospitalConfig: {
      findUnique: jest.fn().mockResolvedValue(opts.config ?? null),
    },
    doctor: {
      findMany: jest.fn().mockResolvedValue(opts.doctors ?? []),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {}, {}, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

describe('consultation fee', () => {
  it('returns only amount + RWF and selects only consultationFee', async () => {
    const { svc, prisma } = build({
      config: { consultationFee: '25000.00', triageFee: '5000.00' },
    });
    const out = await svc.getConsultationFee('h1', patient);
    expect(out).toEqual({ hospitalId: 'h1', amount: 25000, currency: 'RWF' });
    expect(prisma.hospitalConfig.findUnique.mock.calls[0][0].select).toEqual({
      consultationFee: true,
    });
    expect(prisma.hospital.findFirst.mock.calls[0][0].where).toEqual({
      id: 'h1',
      status: 'APPROVED',
    });
  });

  it('404 for a hospital that is not approved, and never reads the config', async () => {
    const { svc, prisma } = build({ approved: false });
    await expect(svc.getConsultationFee('h1', patient)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.hospitalConfig.findUnique).not.toHaveBeenCalled();
  });

  it('404 when no config row exists', async () => {
    const { svc } = build({ config: null });
    await expect(svc.getConsultationFee('h1', patient)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('staff of another hospital are refused; the owner is allowed', async () => {
    const { svc } = build({ config: { consultationFee: 1 } });
    await expect(
      svc.getConsultationFee('h1', { userId: 'stranger', role: 'DOCTOR' }),
    ).rejects.toBeDefined();
    await expect(
      svc.getConsultationFee('h1', { userId: 'owner', role: 'HOSPITAL_ADMIN' }),
    ).resolves.toMatchObject({ amount: 1 });
  });

  it('route roles: patient and hospital staff', () => {
    const roles = Reflect.getMetadata(
      ROLES_KEY,
      HospitalsController.prototype.getConsultationFee,
    );
    expect(roles).toEqual(
      expect.arrayContaining([
        'PATIENT',
        'HOSPITAL_ADMIN',
        'DOCTOR',
        'RECEPTIONIST',
      ]),
    );
  });
});

describe('departments for patients', () => {
  it('groups by specialization with only name/count/status; no names or staff data', async () => {
    const { svc, prisma } = build({
      doctors: [
        { specialization: 'Cardiology', isAvailable: false },
        { specialization: 'Cardiology', isAvailable: true },
        { specialization: 'Pediatrics', isAvailable: false },
      ],
    });
    const out = await svc.getDepartments('h1', patient);
    expect(out).toEqual([
      {
        id: 'cardiology',
        name: 'Cardiology',
        doctorCount: 2,
        status: 'ACTIVE',
      },
      {
        id: 'pediatrics',
        name: 'Pediatrics',
        doctorCount: 1,
        status: 'INACTIVE',
      },
    ]);
    expect(prisma.doctor.findMany.mock.calls[0][0].select).toEqual({
      specialization: true,
      isAvailable: true,
    });
  });

  it('404 for an unapproved hospital without touching doctors', async () => {
    const { svc, prisma } = build({ approved: false });
    await expect(svc.getDepartments('h1', patient)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.doctor.findMany).not.toHaveBeenCalled();
  });

  it('the departments route now allows PATIENT', () => {
    expect(
      Reflect.getMetadata(
        ROLES_KEY,
        HospitalsController.prototype.getDepartments,
      ),
    ).toContain('PATIENT');
  });
});
