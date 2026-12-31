import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { HospitalsService } from './hospitals.service';

jest.mock('bcrypt', () => ({
  hash: jest.fn(async (value: string) => `hash(${value})`),
}));

interface BuildOpts {
  existingUser?: { id: string } | null;
  existingPatient?: { id: string } | null;
}

function build(opts: BuildOpts = {}) {
  const prisma: any = {
    hospital: {
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
    doctor: { findFirst: jest.fn().mockResolvedValue(null) },
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.existingUser ?? null),
      create: jest.fn(async () => ({ id: 'u1', patient: { id: 'pat-1' } })),
    },
    patient: {
      findFirst: jest.fn().mockResolvedValue(opts.existingPatient ?? null),
    },
    hospitalPatientRegistration: {
      create: jest.fn(async () => ({ id: 'reg-1', mrn: 'MRN-2' })),
    },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

const caller = { userId: 'owner', role: 'HOSPITAL_ADMIN' };
const baseDto = {
  firstName: ' Aline ',
  lastName: ' Uwase ',
  phone: ' +250****3456 ',
  email: ' Aline.Uwase@Example.com ',
  dateOfBirth: '1994-05-12',
  gender: 'FEMALE',
  insuranceProvider: 'RSSB',
  insuranceCoverage: 80,
};

describe('front-desk patient creation', () => {
  it('creates the account, the profile and the hospital record in one transaction', async () => {
    const { svc, prisma } = build();

    const res = await svc.createHospitalPatient('h1', caller, baseDto as any);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const userData = prisma.user.create.mock.calls[0][0].data;
    expect(userData).toMatchObject({
      email: 'aline.uwase@example.com',
      role: 'PATIENT',
      isVerified: true,
      firstName: 'Aline',
      lastName: 'Uwase',
      phone: '+250****3456',
    });
    expect(userData.patient.create).toMatchObject({
      firstName: 'Aline',
      lastName: 'Uwase',
      gender: 'FEMALE',
      insuranceProvider: 'RSSB',
      insuranceCoverage: 80,
    });
    expect(userData.patient.create.mrn).toBeTruthy();
    expect(userData.patient.create.dateOfBirth).toEqual(new Date('1994-05-12'));
    expect(prisma.hospitalPatientRegistration.create).toHaveBeenCalledWith({
      data: { hospitalId: 'h1', patientId: 'pat-1', mrn: expect.any(String) },
      select: { id: true, mrn: true },
    });
    expect(res).toMatchObject({
      userId: 'u1',
      patientId: 'pat-1',
      registrationId: 'reg-1',
      mrn: 'MRN-2',
      email: 'aline.uwase@example.com',
    });
  });

  it('returns a temporary password that meets the patient password policy and stores only its hash', async () => {
    const { svc, prisma } = build();

    const res = await svc.createHospitalPatient('h1', caller, baseDto as any);

    expect(res.temporaryPassword).toMatch(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z\d]{12}$/,
    );
    expect(bcrypt.hash as unknown as jest.Mock).toHaveBeenCalledWith(res.temporaryPassword, 10);
    expect(prisma.user.create.mock.calls[0][0].data.password).toBe(
      `hash(${res.temporaryPassword})`,
    );
  });

  it('refuses an email that already belongs to an account', async () => {
    const { svc, prisma } = build({ existingUser: { id: 'u9' } });

    await expect(
      svc.createHospitalPatient('h1', caller, baseDto as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a phone number that already has a patient record', async () => {
    const { svc, prisma } = build({ existingPatient: { id: 'p9' } });

    await expect(
      svc.createHospitalPatient('h1', caller, baseDto as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a blank name or a missing email before touching the database', async () => {
    const { svc, prisma } = build();

    await expect(
      svc.createHospitalPatient('h1', caller, {
        ...baseDto,
        firstName: '  ',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createHospitalPatient('h1', caller, {
        ...baseDto,
        email: '   ',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses someone who is not staff of the hospital', async () => {
    const { svc, prisma } = build();

    await expect(
      svc.createHospitalPatient(
        'h1',
        { userId: 'stranger', role: 'RECEPTIONIST' },
        baseDto as any,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  describe('insurance coverage is admin-only', () => {
    const receptionist = { userId: 'rec', role: 'RECEPTIONIST' };
    const asStaff = () => {
      const b = build();
      b.prisma.hospitalStaff.findFirst.mockResolvedValue({ id: 'hs1', hospitalId: 'h1' });
      return b;
    };

    it('refuses a receptionist who sets a coverage percentage', async () => {
      const { svc, prisma } = asStaff();
      await expect(
        svc.createHospitalPatient('h1', receptionist, { ...baseDto, insuranceCoverage: 80 } as any),
      ).rejects.toMatchObject({ response: { code: 'INSURANCE_COVERAGE_ADMIN_ONLY' } });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('lets a receptionist record insurer, policy and member id without coverage terms', async () => {
      const { svc, prisma } = asStaff();
      const { insuranceCoverage: _omit, ...noCoverage } = baseDto;
      await svc.createHospitalPatient('h1', receptionist, {
        ...noCoverage,
        insurancePolicy: 'P-1',
        insuranceMemberId: 'M-1',
      } as any);
      const created = prisma.user.create.mock.calls[0][0].data.patient.create;
      expect(created).toMatchObject({
        insuranceProvider: 'RSSB',
        insurancePolicy: 'P-1',
        insuranceMemberId: 'M-1',
        insuranceCoverage: 0,
      });
    });

    it('still lets the hospital administrator set coverage', async () => {
      const { svc, prisma } = build();
      await svc.createHospitalPatient('h1', caller, { ...baseDto, insuranceCoverage: 60 } as any);
      expect(prisma.user.create.mock.calls[0][0].data.patient.create.insuranceCoverage).toBe(60);
    });
  });
});
