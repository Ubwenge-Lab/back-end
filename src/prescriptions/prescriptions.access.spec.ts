import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrescriptionsService } from './prescriptions.service';

/**
 * GET /prescriptions/:id must not be readable by arbitrary authenticated users
 * (F-S1, PHI IDOR). Pharmacy access is tested against the real link logic by
 * asserting the OR-conditions that are sent to the database.
 */
function build(opts: {
  prescription?: any;
  doctor?: any;
  hospitalId?: string | null;
  staff?: any;
  managedBranch?: any;
  ownedPharmacy?: any;
  branch?: any;
  linked?: any;
}) {
  const prescription = opts.prescription ?? {
    id: 'RX1',
    patientId: 'P1',
    hospitalId: 'H1',
    doctorId: 'D1',
    patient: { id: 'P1', userId: 'patientUser' },
  };
  const prisma: any = {
    prescription: {
      findUnique: jest.fn().mockResolvedValue(prescription),
      findFirst: jest.fn().mockResolvedValue(opts.linked ?? null),
    },
    doctor: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
        if (where.id) return opts.doctor && opts.doctor.id === where.id ? opts.doctor : null;
        return opts.hospitalId ? { hospitalId: opts.hospitalId } : null;
      }),
    },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
    hospital: { findFirst: jest.fn().mockResolvedValue(null) },
    staff: { findFirst: jest.fn().mockResolvedValue(opts.staff ?? null) },
    branch: {
      findFirst: jest.fn().mockResolvedValue(opts.managedBranch ?? null),
      findUnique: jest.fn().mockResolvedValue(opts.branch ?? null),
    },
    pharmacy: { findFirst: jest.fn().mockResolvedValue(opts.ownedPharmacy ?? null) },
  };
  const svc: any = Object.create(PrescriptionsService.prototype);
  svc.prisma = prisma;
  return { svc: svc as PrescriptionsService, prisma };
}

const read = (svc: PrescriptionsService, sub: string, role: string) =>
  svc.findByIdForCaller('RX1', { sub, role });

describe('PrescriptionsService.findByIdForCaller', () => {
  it('404 for an unknown prescription', async () => {
    const { svc, prisma } = build({});
    prisma.prescription.findUnique.mockResolvedValue(null);
    await expect(read(svc, 'u', 'PATIENT')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('owning patient is allowed', async () => {
    const { svc } = build({});
    await expect(read(svc, 'patientUser', 'PATIENT')).resolves.toMatchObject({ id: 'RX1' });
  });

  it('a different patient gets 403', async () => {
    const { svc } = build({});
    await expect(read(svc, 'alice', 'PATIENT')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('prescribing doctor is allowed', async () => {
    const { svc } = build({ doctor: { id: 'D1' } });
    await expect(read(svc, 'docUser', 'DOCTOR')).resolves.toMatchObject({ id: 'RX1' });
  });

  it('a doctor / admin / nurse of the same hospital is allowed', async () => {
    const { svc } = build({ hospitalId: 'H1' });
    await expect(read(svc, 'colleague', 'DOCTOR')).resolves.toMatchObject({ id: 'RX1' });
  });

  it('a doctor / admin / nurse of ANOTHER hospital gets 403', async () => {
    const { svc } = build({ hospitalId: 'H2' });
    await expect(read(svc, 'foreign', 'DOCTOR')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(read(svc, 'foreign', 'HOSPITAL_ADMIN')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(read(svc, 'foreign', 'NURSE')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('super and system admin are allowed', async () => {
    const { svc } = build({});
    await expect(read(svc, 'x', 'SUPER_ADMIN')).resolves.toBeDefined();
    await expect(read(svc, 'x', 'SYSTEM_ADMIN')).resolves.toBeDefined();
  });

  it('a pharmacist with no link to the prescription gets 403', async () => {
    const { svc } = build({
      staff: { branchId: 'B9' },
      branch: { pharmacyId: 'PH9' },
      linked: null,
    });
    await expect(read(svc, 'pharm', 'PHARMACIST')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a pharmacist whose branch is linked (counter upload / matched stock / order) is allowed', async () => {
    const { svc, prisma } = build({
      staff: { branchId: 'B1' },
      branch: { pharmacyId: 'PH1' },
      linked: { id: 'RX1' },
    });
    await expect(read(svc, 'pharm', 'PHARMACIST')).resolves.toMatchObject({ id: 'RX1' });
    const where = prisma.prescription.findFirst.mock.calls[0][0].where;
    expect(where.id).toBe('RX1');
    expect(JSON.stringify(where.OR)).toContain('"branchId":"B1"');
    expect(JSON.stringify(where.OR)).toContain('order');
    expect(JSON.stringify(where.OR)).toContain('matchedMedication');
  });

  it('a pharmacy owner is matched on its pharmacyId links', async () => {
    const { svc, prisma } = build({ ownedPharmacy: { id: 'PH1' }, linked: { id: 'RX1' } });
    await expect(read(svc, 'owner', 'PHARMACY')).resolves.toMatchObject({ id: 'RX1' });
    expect(JSON.stringify(prisma.prescription.findFirst.mock.calls[0][0].where.OR)).toContain(
      '"pharmacyId":"PH1"',
    );
  });

  it('a user with no patient/hospital/pharmacy affiliation gets 403', async () => {
    const { svc } = build({});
    await expect(read(svc, 'nobody', 'RECEPTIONIST')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('PrescriptionsService.findByPatientMrn tenant scoping', () => {
  function mrnSvc(callerHospital: string | null) {
    const prisma: any = {
      hospitalPatientRegistration: {
        findUnique: jest.fn().mockResolvedValue({ patientId: 'P1', hospitalId: 'H1', mrn: 'M1' }),
      },
      patient: { findUnique: jest.fn().mockResolvedValue({ userId: 'patientUser' }) },
      prescription: { findMany: jest.fn().mockResolvedValue([{ id: 'RX1' }]) },
    };
    const svc: any = Object.create(PrescriptionsService.prototype);
    svc.prisma = prisma;
    svc.resolveCallerHospitalId = jest.fn().mockResolvedValue(callerHospital);
    return svc as PrescriptionsService;
  }
  it('own hospital staff OK, foreign hospital staff 404', async () => {
    await expect(mrnSvc('H1').findByPatientMrn('M1', 'H1', { sub: 's', role: 'NURSE' })).resolves.toHaveLength(1);
    await expect(mrnSvc('H2').findByPatientMrn('M1', 'H1', { sub: 's', role: 'NURSE' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
  it('a patient can read only their own MRN', async () => {
    await expect(
      mrnSvc(null).findByPatientMrn('M1', 'H1', { sub: 'patientUser', role: 'PATIENT' }),
    ).resolves.toHaveLength(1);
    await expect(
      mrnSvc(null).findByPatientMrn('M1', 'H1', { sub: 'alice', role: 'PATIENT' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('PrescriptionsService.updateStatus tenancy', () => {
  const dto: any = { status: 'APPROVED' };
  const setup = (opts: Parameters<typeof build>[0]) => {
    const b = build(opts);
    (b.prisma.prescription as any).update = jest.fn().mockResolvedValue({ id: 'RX1', status: 'APPROVED' });
    (b.svc as any).notificationsService = { create: jest.fn().mockResolvedValue({}) };
    return b;
  };

  it('403 for a pharmacist with no link to the prescription, nothing written', async () => {
    const { svc, prisma } = setup({ staff: { branchId: 'B9' }, branch: { pharmacyId: 'PH9' }, linked: null });
    await expect(svc.updateStatus('RX1', dto, { sub: 'pharm', role: 'PHARMACIST' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect((prisma.prescription as any).update).not.toHaveBeenCalled();
  });

  it('allows the branch the prescription was sent to', async () => {
    const { svc, prisma } = setup({ staff: { branchId: 'B1' }, branch: { pharmacyId: 'PH1' }, linked: { id: 'RX1' } });
    await expect(svc.updateStatus('RX1', dto, { sub: 'pharm', role: 'PHARMACIST' })).resolves.toBeDefined();
    expect((prisma.prescription as any).update).toHaveBeenCalled();
  });

  it('a rejection needs a reason the patient can read', async () => {
    const { svc } = setup({ staff: { branchId: 'B1' }, branch: { pharmacyId: 'PH1' }, linked: { id: 'RX1' } });
    await expect(
      svc.updateStatus('RX1', { status: 'REJECTED' } as any, { sub: 'pharm', role: 'PHARMACIST' }),
    ).rejects.toThrow('A rejection reason is required');
  });
});
