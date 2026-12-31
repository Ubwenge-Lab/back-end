import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { HospitalsService } from './hospitals.service';

interface BuildOpts {
  doctors?: any[];
  nurses?: any[];
  listed?: Array<{ id: string; name: string }>;
  duplicate?: { id: string } | null;
}

function build(opts: BuildOpts = {}) {
  const prisma: any = {
    hospital: {
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    doctor: {
      findMany: jest.fn().mockResolvedValue(opts.doctors ?? []),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    hospitalStaff: {
      findMany: jest.fn().mockResolvedValue(opts.nurses ?? []),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    hospitalDepartment: {
      findMany: jest.fn().mockResolvedValue(opts.listed ?? []),
      findFirst: jest.fn().mockResolvedValue(opts.duplicate ?? null),
      create: jest.fn(async ({ data }: any) => ({
        id: 'dep-new',
        name: data.name,
      })),
    },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

const caller = { userId: 'owner', role: 'HOSPITAL_ADMIN' };

describe('hospital departments', () => {
  it('lists a department the hospital added even before any doctor is posted to it', async () => {
    const { svc } = build({
      listed: [{ id: 'dep-1', name: 'Dermatology' }],
      doctors: [
        {
          specialization: 'Cardiology',
          isAvailable: true,
          isDepartmentHead: false,
          firstName: 'A',
          lastName: 'B',
        },
      ],
    });

    const list = await svc.getDepartments('h1', caller);

    expect(list.map((d) => d.name)).toEqual(['Cardiology', 'Dermatology']);
    const derm = list.find((d) => d.name === 'Dermatology')!;
    expect(derm).toEqual({
      id: 'dep-1',
      name: 'Dermatology',
      doctorCount: 0,
      nurseCount: 0,
      status: 'INACTIVE',
      head: null,
    });
    const cardio = list.find((d) => d.name === 'Cardiology')!;
    expect(cardio).toMatchObject({
      id: 'cardiology',
      doctorCount: 1,
      status: 'ACTIVE',
    });
  });

  it('merges a listed name with doctors of the same name regardless of case', async () => {
    const { svc } = build({
      listed: [{ id: 'dep-2', name: 'cardiology' }],
      doctors: [
        {
          specialization: 'Cardiology',
          isAvailable: false,
          isDepartmentHead: false,
          firstName: 'A',
          lastName: 'B',
        },
      ],
    });

    const list = await svc.getDepartments('h1', caller);

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'dep-2',
      name: 'cardiology',
      doctorCount: 1,
      status: 'INACTIVE',
    });
  });

  it('adds a department with a trimmed, single-spaced name', async () => {
    const { svc, prisma } = build();

    const created = await svc.createDepartment(
      'h1',
      caller,
      '  Dermatology   Clinic ',
    );

    expect(prisma.hospitalDepartment.create).toHaveBeenCalledWith({
      data: { hospitalId: 'h1', name: 'Dermatology Clinic' },
      select: { id: true, name: true },
    });
    expect(created).toEqual({
      id: 'dep-new',
      name: 'Dermatology Clinic',
      doctorCount: 0,
      nurseCount: 0,
      status: 'INACTIVE',
      head: null,
    });
  });

  it('refuses a duplicate name (case-insensitive)', async () => {
    const { svc, prisma } = build({ duplicate: { id: 'dep-1' } });

    await expect(
      svc.createDepartment('h1', caller, 'cardiology'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.hospitalDepartment.create).not.toHaveBeenCalled();
  });

  it('refuses a blank or over-long name before touching the database', async () => {
    const { svc, prisma } = build();

    await expect(
      svc.createDepartment('h1', caller, '   '),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.createDepartment('h1', caller, 'x'.repeat(81)),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.hospitalDepartment.create).not.toHaveBeenCalled();
  });

  it('refuses someone who is not staff of the hospital', async () => {
    const { svc, prisma } = build();

    await expect(
      svc.createDepartment(
        'h1',
        { userId: 'stranger', role: 'HOSPITAL_ADMIN' },
        'Dermatology',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.hospitalDepartment.create).not.toHaveBeenCalled();
  });
});
