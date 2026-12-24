import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { HospitalsService } from './hospitals.service';
import {
  RegisterExistingPatientDto,
  SearchPatientDto,
} from './dto/patient-lookup.dto';
import { PatientsService } from '../patients/patients.service';

const PATIENT = {
  id: 'p1',
  firstName: 'Alice',
  lastName: 'Mukamana',
  phone: '0788123456',
  dateOfBirth: null,
  gender: 'F',
  insuranceProvider: 'RSSB',
};

function hospitalsSvc(related: boolean, staffOf = 'h1') {
  const hit = jest.fn().mockResolvedValue(related ? { id: 'x' } : null);
  const prisma: any = {
    hospital: {
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    doctor: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.hospitalId === staffOf && where.userId === 'doc'
          ? { id: 'd' }
          : null,
      ),
    },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
    patient: { findFirst: jest.fn().mockResolvedValue(PATIENT) },
    hospitalPatientRegistration: { findFirst: hit },
    appointment: { findFirst: hit },
    inpatientAdmission: { findFirst: hit },
    prescription: { findFirst: hit },
    hospitalInvoice: { findFirst: hit },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {}, {}, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

describe('F-08 hospital patient search', () => {
  it('related patient: trimmed fields, no national id/address/email', async () => {
    const { svc, prisma } = hospitalsSvc(true);
    const out: any = await svc.searchPatient('h1', '0788123456', {
      userId: 'doc',
      role: 'DOCTOR',
    });
    expect(out.registered).toBe(true);
    expect(out).not.toHaveProperty('nationalId');
    expect(out).not.toHaveProperty('address');
    expect(out).not.toHaveProperty('user');
    expect(prisma.patient.findFirst.mock.calls[0][0].select).toBeDefined();
  });

  it('unrelated patient: masked minimal answer only', async () => {
    const { svc } = hospitalsSvc(false);
    const out: any = await svc.searchPatient('h1', '0788123456', {
      userId: 'doc',
      role: 'DOCTOR',
    });
    expect(out).toEqual({
      id: 'p1',
      firstName: 'Alice',
      lastName: 'M.',
      phone: '***456',
      registered: false,
    });
  });

  it("another hospital's staff cannot search through this hospital's route", async () => {
    const { svc, prisma } = hospitalsSvc(true, 'other-hospital');
    await expect(
      svc.searchPatient('h1', '0788123456', { userId: 'doc', role: 'DOCTOR' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.patient.findFirst).not.toHaveBeenCalled();
  });

  it('unknown identifier gives 404 without echoing the identifier', async () => {
    const { svc, prisma } = hospitalsSvc(true);
    prisma.patient.findFirst.mockResolvedValue(null);
    const err: any = await svc
      .searchPatient('h1', '0700000000', {
        userId: 'owner',
        role: 'HOSPITAL_ADMIN',
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).not.toContain('0700000000');
  });

  it('DTO rejects objects, arrays and too-short identifiers', async () => {
    for (const bad of [{ contains: 'a' }, ['0788'], 'ab', 42, undefined]) {
      const dto = plainToInstance(SearchPatientDto, { identifier: bad });
      expect((await validate(dto)).length).toBeGreaterThan(0);
    }
    const ok = plainToInstance(SearchPatientDto, { identifier: '0788123456' });
    expect(await validate(ok)).toHaveLength(0);
    const badId = plainToInstance(RegisterExistingPatientDto, {
      patientId: { not: 'x' },
    });
    expect((await validate(badId)).length).toBeGreaterThan(0);
  });
});

describe('F-08 hospital admin medical history is scoped to own hospital', () => {
  function build(related: boolean) {
    const rowsSeen: any[] = [];
    const hit = jest.fn().mockResolvedValue(related ? { id: 'x' } : null);
    const list = jest.fn(async (a: any) => {
      rowsSeen.push(a.where);
      return [];
    });
    const prisma: any = {
      patient: {
        findFirst: jest.fn().mockResolvedValue({ id: 'p1', userId: 'pu' }),
      },
      hospital: { findUnique: jest.fn().mockResolvedValue({ id: 'h1' }) },
      hospitalPatientRegistration: { findFirst: hit },
      appointment: {
        findFirst: hit,
        findMany: list,
        count: jest.fn().mockResolvedValue(0),
      },
      prescription: {
        findFirst: hit,
        findMany: list,
        count: jest.fn().mockResolvedValue(0),
      },
      hospitalInvoice: {
        findFirst: hit,
        findMany: list,
        count: jest.fn().mockResolvedValue(0),
      },
      medicalRecordLog: { create: jest.fn() },
    };
    const svc = new (PatientsService as any)(prisma, {}, {});
    return { svc: svc as PatientsService, rowsSeen, prisma };
  }

  it('unrelated patient: 404 and no log or rows', async () => {
    const { svc, prisma } = build(false);
    await expect(
      svc.getMasterMedicalHistory(
        'p1',
        { sub: 'admin', role: 'HOSPITAL_ADMIN' },
        '1',
        '10',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.medicalRecordLog.create).not.toHaveBeenCalled();
  });

  it('related patient: every history query is filtered by the admin hospital', async () => {
    const { svc, rowsSeen } = build(true);
    await svc.getMasterMedicalHistory(
      'p1',
      { sub: 'admin', role: 'HOSPITAL_ADMIN' },
      '1',
      '10',
    );
    expect(rowsSeen).toHaveLength(3);
    for (const w of rowsSeen)
      expect(w).toEqual({ patientId: 'p1', hospitalId: 'h1' });
  });

  it('hospital admin without a hospital profile is refused', async () => {
    const { svc, prisma } = build(true);
    prisma.hospital.findUnique.mockResolvedValue(null);
    await expect(
      svc.getMasterMedicalHistory(
        'p1',
        { sub: 'admin', role: 'HOSPITAL_ADMIN' },
        '1',
        '10',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('super admin is not scoped', async () => {
    const { svc, rowsSeen } = build(false);
    await svc.getMasterMedicalHistory(
      'p1',
      { sub: 's', role: 'SUPER_ADMIN' },
      '1',
      '10',
    );
    for (const w of rowsSeen) expect(w).toEqual({ patientId: 'p1' });
  });
});
