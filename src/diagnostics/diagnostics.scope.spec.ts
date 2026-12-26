import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { DiagnosticsService } from './diagnostics.service';

/** prisma double: caller `u-a` runs hospital A; orders belong to doctor d-a (A) or d-b (B). */
function build() {
  const prisma: any = {
    hospital: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.userId === 'u-admin-a' ? { id: 'A' } : null,
      ),
    },
    hospitalStaff: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.userId === 'u-tech-a'
          ? { hospitalId: 'A' }
          : where.userId === 'u-tech-b'
            ? { hospitalId: 'B' }
            : null,
      ),
    },
    doctor: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.userId === 'u-doc-a' ? { hospitalId: 'A' } : null,
      ),
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.userId === 'u-doc-a')
          return { id: 'd-a', userId: 'u-doc-a', hospitalId: 'A' };
        if (where.id === 'd-a')
          return { id: 'd-a', userId: 'u-doc-a', hospitalId: 'A' };
        if (where.id === 'd-b')
          return { id: 'd-b', userId: 'u-doc-b', hospitalId: 'B' };
        return null;
      }),
    },
    patient: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'p1'
          ? { id: 'p1', userId: 'u-alice' }
          : where.id === 'p2'
            ? { id: 'p2', userId: 'u-bob' }
            : null,
      ),
    },
    user: {
      findUnique: jest.fn(async ({ where }: any) => ({
        id: where.id,
        role:
          where.id === 'u-tech-a' || where.id === 'u-tech-b'
            ? 'TECHNICIAN'
            : 'PATIENT',
      })),
    },
    hospitalPatientRegistration: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    appointment: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    inpatientAdmission: { findFirst: jest.fn().mockResolvedValue(null) },
    diagnosticOrder: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'o-b'
          ? {
              id: 'o-b',
              doctorId: 'd-b',
              patientId: 'p2',
              fileUrl: 'f',
              doctor: { hospitalId: 'B' },
              patient: {},
            }
          : {
              id: 'o-a',
              doctorId: 'd-a',
              patientId: 'p1',
              fileUrl: 'f',
              doctor: { hospitalId: 'A' },
              patient: { firstName: 'x', lastName: 'y' },
            },
      ),
      update: jest.fn(async () => ({ id: 'o-a' })),
      create: jest.fn(async () => ({ id: 'new' })),
    },
  };
  const svc = new DiagnosticsService(
    prisma,
    { create: jest.fn() } as any,
    { emit: jest.fn() } as any,
  );
  return { svc, prisma };
}

describe('diagnostics: patient ownership and hospital scoping', () => {
  it('patient reads their own history', async () => {
    const { svc, prisma } = build();
    await svc.getPatientHistory('p1', { userId: 'u-alice', role: 'PATIENT' });
    expect(prisma.diagnosticOrder.findMany.mock.calls[0][0].where).toEqual({
      patientId: 'p1',
    });
  });

  it("patient cannot read another patient's history (404, no query)", async () => {
    const { svc, prisma } = build();
    await expect(
      svc.getPatientHistory('p2', { userId: 'u-alice', role: 'PATIENT' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.diagnosticOrder.findMany).not.toHaveBeenCalled();
  });

  it('staff history is limited to their own hospital', async () => {
    const { svc, prisma } = build();
    await svc.getPatientHistory('p1', {
      userId: 'u-tech-a',
      role: 'TECHNICIAN',
    });
    expect(prisma.diagnosticOrder.findMany.mock.calls[0][0].where).toEqual({
      patientId: 'p1',
      doctor: { hospitalId: 'A' },
    });
  });

  it('a caller with no hospital gets 403 on history and queue', async () => {
    const { svc } = build();
    await expect(
      svc.getPatientHistory('p1', { userId: 'nobody', role: 'NURSE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      svc.getQueue({ userId: 'nobody', role: 'NURSE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('queue is filtered to the caller hospital; super admin sees all', async () => {
    const { svc, prisma } = build();
    await svc.getQueue(
      { userId: 'u-tech-a', role: 'TECHNICIAN' },
      'PENDING' as any,
    );
    expect(prisma.diagnosticOrder.findMany.mock.calls[0][0].where).toEqual({
      status: 'PENDING',
      doctor: { hospitalId: 'A' },
    });
    await svc.getQueue({ userId: 'su', role: 'SUPER_ADMIN' });
    expect(prisma.diagnosticOrder.findMany.mock.calls[1][0].where).toEqual({});
  });

  it('updateFindings: own hospital allowed, other hospital 403 and no write', async () => {
    const { svc, prisma } = build();
    await svc.updateFindings(
      'o-a',
      'u-tech-a',
      { findings: 'ok' } as any,
      'TECHNICIAN',
    );
    expect(prisma.diagnosticOrder.update).toHaveBeenCalledTimes(1);
    await expect(
      svc.updateFindings(
        'o-b',
        'u-tech-a',
        { findings: 'x' } as any,
        'TECHNICIAN',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.diagnosticOrder.update).toHaveBeenCalledTimes(1);
  });

  it('secure file: same-hospital technician allowed, other-hospital 403, owner patient allowed', async () => {
    const { svc, prisma } = build();
    const ok = await svc.getSecureFileUrl('o-a', 'u-tech-a');
    expect(ok.secureUrl).toBeDefined();
    await expect(
      svc.getSecureFileUrl('o-b', 'u-tech-a'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    prisma.patient.findUnique.mockImplementation(async ({ where }: any) =>
      where.userId === 'u-alice' ? { id: 'p1' } : null,
    );
    const own = await svc.getSecureFileUrl('o-a', 'u-alice');
    expect(own.secureUrl).toBeDefined();
  });

  it('create: doctor can order for a patient linked to their hospital, not for an unlinked one', async () => {
    const { svc, prisma } = build();
    const dto: any = { patientId: 'p1', testType: 'BLOOD', icd10Code: 'A00' };
    await expect(svc.create('u-doc-a', dto)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.diagnosticOrder.create).not.toHaveBeenCalled();
    prisma.hospitalPatientRegistration.findFirst.mockResolvedValue({
      patientId: 'p1',
    });
    await svc.create('u-doc-a', dto);
    expect(prisma.diagnosticOrder.create).toHaveBeenCalledTimes(1);
  });

  it('create: a linked appointment from another hospital or patient is refused', async () => {
    const { svc, prisma } = build();
    prisma.hospitalPatientRegistration.findFirst.mockResolvedValue({
      patientId: 'p1',
    });
    prisma.appointment.findUnique.mockResolvedValue({
      id: 'ap',
      patientId: 'p1',
      hospitalId: 'B',
    });
    await expect(
      svc.create('u-doc-a', {
        patientId: 'p1',
        appointmentId: 'ap',
        testType: 'BLOOD',
        icd10Code: 'A00',
      } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
