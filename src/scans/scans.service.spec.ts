import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrescriptionsService } from '../prescriptions/prescriptions.service';
import { ScansService } from './scans.service';

/**
 * Authorization matrix for reading a scan. Scan access delegates to the real
 * PrescriptionsService.findByIdForCaller rules (same as GET /prescriptions/:id),
 * with the database stubbed.
 */
function build(opts: {
  doctor?: any;
  hospitalId?: string | null;
  staff?: any;
  branch?: any;
  linked?: any;
  configured?: boolean;
  scan?: any;
}) {
  const rx = {
    id: 'RX1',
    patientId: 'P1',
    hospitalId: 'H1',
    doctorId: 'D1',
    patient: { id: 'P1', userId: 'patientUser' },
  };
  const prisma: any = {
    prescription: {
      findUnique: jest.fn().mockResolvedValue(rx),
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
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(opts.branch ?? null),
    },
    pharmacy: { findFirst: jest.fn().mockResolvedValue(null) },
    patient: { findUnique: jest.fn().mockResolvedValue({ id: 'P1' }) },
    prescriptionScan: {
      create: jest.fn().mockResolvedValue({ id: 'S1' }),
      findFirst: jest.fn().mockResolvedValue(opts.scan ?? null),
    },
  };
  const rxSvc: any = Object.create(PrescriptionsService.prototype);
  rxSvc.prisma = prisma;
  const storage: any = {
    isConfigured: jest.fn().mockReturnValue(opts.configured ?? true),
    put: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    signedGetUrl: jest.fn().mockResolvedValue('https://signed.example/x'),
  };
  return { svc: new ScansService(prisma, storage, rxSvc), prisma, storage };
}

const scan = (over: any = {}) => ({
  prescriptionId: 'RX1',
  uploadedByUserId: null,
  patient: { userId: 'patientUser' },
  ...over,
});
const can = (svc: ScansService, sub: string, role: string, s = scan()) =>
  svc.canRead(s, { sub, role });

describe('ScansService.canRead matrix', () => {
  it('owner patient', async () => {
    expect(await can(build({}).svc, 'patientUser', 'PATIENT')).toBe(true);
  });
  it('another patient is denied', async () => {
    expect(await can(build({}).svc, 'alice', 'PATIENT')).toBe(false);
  });
  it('prescribing doctor', async () => {
    expect(await can(build({ doctor: { id: 'D1' } }).svc, 'doc', 'DOCTOR')).toBe(true);
  });
  it('same-hospital staff', async () => {
    expect(await can(build({ hospitalId: 'H1' }).svc, 'nurse', 'NURSE')).toBe(true);
  });
  it('other-hospital staff', async () => {
    expect(await can(build({ hospitalId: 'H2' }).svc, 'nurse2', 'NURSE')).toBe(false);
  });
  it('pharmacy with a dispensing/order link', async () => {
    const { svc } = build({
      staff: { branchId: 'B1' },
      branch: { pharmacyId: 'PH1' },
      linked: { id: 'RX1' },
    });
    expect(await can(svc, 'pharm', 'PHARMACIST')).toBe(true);
  });
  it('pharmacy without a link', async () => {
    const { svc } = build({ staff: { branchId: 'B1' }, branch: { pharmacyId: 'PH1' } });
    expect(await can(svc, 'pharm', 'PHARMACIST')).toBe(false);
  });
  it('unlinked scan: only the owner or the uploader', async () => {
    const { svc } = build({ doctor: { id: 'D1' }, hospitalId: 'H1' });
    const s = scan({ prescriptionId: null, uploadedByUserId: 'counter' });
    expect(await can(svc, 'doc', 'DOCTOR', s)).toBe(false);
    expect(await can(svc, 'counter', 'PHARMACIST', s)).toBe(true);
    expect(await can(svc, 'patientUser', 'PATIENT', s)).toBe(true);
  });
});

describe('ScansService.upload', () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(32, 2),
  ]);
  const file = (b: Buffer) => ({ buffer: b, size: b.length });

  it('503 when storage is not configured (no DB fallback)', async () => {
    const { svc, prisma } = build({ configured: false });
    await expect(
      svc.upload({ sub: 'patientUser', role: 'PATIENT' }, file(png)),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.prescriptionScan.create).not.toHaveBeenCalled();
  });

  it('rejects a file whose bytes are not an allowed type', async () => {
    const { svc, storage } = build({});
    await expect(
      svc.upload({ sub: 'patientUser', role: 'PATIENT' }, file(Buffer.from('<html>hello world</html>'))),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('patient upload stores under scans/<patientId>/<uuid> and the real mime', async () => {
    const { svc, storage, prisma } = build({});
    await svc.upload({ sub: 'patientUser', role: 'PATIENT' }, file(png));
    expect(storage.put.mock.calls[0][0]).toMatch(/^scans\/P1\/[0-9a-f-]{36}$/);
    expect(storage.put.mock.calls[0][2]).toBe('image/png');
    expect(prisma.prescriptionScan.create.mock.calls[0][0].data.patientId).toBe('P1');
  });

  it('staff must name a prescription they can read; unrelated staff get 403', async () => {
    const a = build({});
    await expect(
      a.svc.upload({ sub: 'x', role: 'PHARMACIST' }, file(png)),
    ).rejects.toBeInstanceOf(BadRequestException);
    const b = build({ hospitalId: 'H2' });
    await expect(
      b.svc.upload({ sub: 'nurse2', role: 'NURSE' }, file(png), 'RX1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const c = build({ hospitalId: 'H1' });
    await c.svc.upload({ sub: 'nurse', role: 'NURSE' }, file(png), 'RX1');
    expect(c.prisma.prescriptionScan.create.mock.calls[0][0].data.patientId).toBe('P1');
  });

  it('patient cannot attach a scan to someone else\'s prescription', async () => {
    const { svc, prisma } = build({});
    prisma.patient.findUnique.mockResolvedValue({ id: 'P-other' });
    await expect(
      svc.upload({ sub: 'u', role: 'PATIENT' }, file(png), 'RX1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('delete by a non-owner is 403, unknown is 404', async () => {
    const hit = build({ scan: { id: 'S1', objectKey: 'k', patient: { userId: 'patientUser' } } });
    await expect(hit.svc.remove('S1', { sub: 'alice', role: 'PATIENT' })).rejects.toBeInstanceOf(ForbiddenException);
    const miss = build({});
    await expect(miss.svc.remove('S1', { sub: 'alice', role: 'PATIENT' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
