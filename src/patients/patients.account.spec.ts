import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PatientsService } from './patients.service';
import { InMemoryDocumentStorage } from '../verification/storage/in-memory-document-storage';
import { setLegacyDocumentStorage } from '../common/legacy-documents/legacy-document-store';

function build(
  opts: {
    user?: any;
    patient?: any;
    scans?: {
      id: string;
      patientId: string;
      objectKey: string;
      deletedAt: Date | null;
    }[];
    removeImpl?: (key: string) => Promise<void>;
    legacyKeys?: { k: string }[];
    doseRows?: any[];
    doseError?: unknown;
  } = {},
) {
  const scans = opts.scans ?? [];
  const prisma: any = {
    prescriptionScan: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of scans)
          if (r.patientId === where.patientId && r.deletedAt === null) {
            r.deletedAt = data.deletedAt;
            count++;
          }
        return { count };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        scans
          .filter((r) => r.patientId === where.patientId)
          .map((r) => ({ id: r.id, objectKey: r.objectKey })),
      ),
      deleteMany: jest.fn(async ({ where }: any) => {
        const i = scans.findIndex((r) => r.id === where.id);
        if (i >= 0) scans.splice(i, 1);
        return { count: i >= 0 ? 1 : 0 };
      }),
    },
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
    $queryRaw: jest.fn().mockResolvedValue(opts.legacyKeys ?? []),
    prescription: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    order: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    cartItem: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    appointment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    doseEvent: {
      findMany: jest.fn().mockResolvedValue(opts.doseRows ?? []),
      deleteMany: jest.fn(async () => {
        if (opts.doseError) throw opts.doseError;
        return { count: 0 };
      }),
    },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  };
  const storage = {
    remove: jest.fn(opts.removeImpl ?? (async () => undefined)),
  };
  const svc = new (PatientsService as any)(prisma, {}, storage);
  return { svc: svc as PatientsService, prisma, storage, scans };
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

describe('patient data export: dose log', () => {
  it('includes the dose events of the caller (no medicine data exists to include)', async () => {
    const rows = [
      {
        reminderId: '3f0c6a52-6a1e-4c1f-9d5e-0a7b1d2c3e4f',
        scheduledAt: new Date('2026-12-31T06:00:00Z'),
        status: 'TAKEN',
        recordedAt: new Date('2026-12-31T06:05:00Z'),
      },
    ];
    const { svc, prisma } = build({
      user: account,
      patient: patientExport,
      doseRows: rows,
    });
    const out: any = await svc.exportMyData('u1');
    expect(out.doseEvents).toEqual(rows);
    expect(prisma.doseEvent.findMany.mock.calls[0][0].where).toEqual({
      userId: 'u1',
    });
  });

  it('exports an empty list when the table is not migrated yet', async () => {
    const { svc, prisma } = build({ user: account, patient: patientExport });
    prisma.doseEvent.findMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('missing', {
        code: 'P2021',
        clientVersion: 'x',
      }),
    );
    const out: any = await svc.exportMyData('u1');
    expect(out.doseEvents).toEqual([]);
  });
});

describe('patient account deletion: dose log', () => {
  it('deletes the dose events of the caller', async () => {
    const { svc, prisma } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
    });
    await svc.deleteMyAccount('u1');
    expect(prisma.doseEvent.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
    });
  });

  it('still deletes the account when the table is not migrated yet', async () => {
    const { svc } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
      doseError: new Prisma.PrismaClientKnownRequestError('missing', {
        code: 'P2021',
        clientVersion: 'x',
      }),
    });
    await expect(svc.deleteMyAccount('u1')).resolves.toMatchObject({
      deleted: true,
    });
  });

  it('still deletes the account when the dose purge fails for another reason', async () => {
    const { svc } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
      doseError: new Error('boom'),
    });
    await expect(svc.deleteMyAccount('u1')).resolves.toMatchObject({
      deleted: true,
    });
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

  it('clears legacy inline prescription images and order image fields for the patient only, inside the transaction', async () => {
    const { svc, prisma } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
    });
    let inTx = false;
    prisma.$transaction.mockImplementation(async (cb: any) => {
      inTx = true;
      try {
        return await cb(prisma);
      } finally {
        inTx = false;
      }
    });
    const seen: boolean[] = [];
    prisma.prescription.updateMany.mockImplementation(async () => {
      seen.push(inTx);
      return { count: 2 };
    });
    prisma.order.updateMany.mockImplementation(async () => {
      seen.push(inTx);
      return { count: 1 };
    });

    await svc.deleteMyAccount('u1');

    expect(prisma.prescription.updateMany).toHaveBeenCalledWith({
      where: { patientId: 'p1' },
      data: { fileUrl: null, fileName: null, fileType: null },
    });
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { patientId: 'p1' },
      data: { prescriptionImageUrl: null },
    });
    expect(seen).toEqual([true, true]);
  });

  it('still deletes the account when there is no patient profile row', async () => {
    const { svc, prisma } = build({
      user: { id: 'u1', role: 'PATIENT', patient: null },
    });

    await svc.deleteMyAccount('u1');

    expect(prisma.user.update).toHaveBeenCalled();
    expect(prisma.patient.update).not.toHaveBeenCalled();
    expect(prisma.cartItem.deleteMany).not.toHaveBeenCalled();
    expect(prisma.prescription.updateMany).not.toHaveBeenCalled();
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

describe('patient account deletion: prescription scans', () => {
  const user = { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } };
  const mk = () => [
    { id: 's1', patientId: 'p1', objectKey: 'scans/p1/a', deletedAt: null },
    { id: 's2', patientId: 'p1', objectKey: 'scans/p1/b', deletedAt: null },
    { id: 's3', patientId: 'p2', objectKey: 'scans/p2/c', deletedAt: null },
  ];

  it('removes the objects and rows of the caller only', async () => {
    const { svc, storage, scans } = build({ user, scans: mk() });
    await svc.deleteMyAccount('u1');
    expect(storage.remove.mock.calls.map((c) => c[0]).sort()).toEqual([
      'scans/p1/a',
      'scans/p1/b',
    ]);
    expect(scans.map((r) => r.id)).toEqual(['s3']);
    expect(scans[0].deletedAt).toBeNull();
  });

  it('tolerates a storage failure: account still deleted, failed row kept soft-deleted for retry', async () => {
    const { svc, storage, scans } = build({
      user,
      scans: mk(),
      removeImpl: async (k) => {
        if (k.endsWith('/a')) throw new Error('R2 down');
      },
    });
    const out = await svc.deleteMyAccount('u1');
    expect(out.deleted).toBe(true);
    expect(storage.remove).toHaveBeenCalledTimes(2);
    const left = scans.find((r) => r.id === 's1');
    expect(left?.deletedAt).toBeInstanceOf(Date);
    expect(scans.map((r) => r.id).sort()).toEqual(['s1', 's3']);
  });

  it('a second call retries leftovers and is otherwise a no-op', async () => {
    let fail = true;
    const { svc, storage, scans } = build({
      user,
      scans: mk(),
      removeImpl: async () => {
        if (fail) throw new Error('down');
      },
    });
    await svc.deleteMyAccount('u1');
    expect(scans.filter((r) => r.patientId === 'p1')).toHaveLength(2);
    fail = false;
    await svc.deleteMyAccount('u1');
    expect(scans.map((r) => r.id)).toEqual(['s3']);
    storage.remove.mockClear();
    await svc.deleteMyAccount('u1');
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('makes no storage call when the patient has no scans', async () => {
    const { svc, storage } = build({ user, scans: [] });
    await svc.deleteMyAccount('u1');
    expect(storage.remove).not.toHaveBeenCalled();
  });
});

describe('patient account deletion: documents in object storage', () => {
  afterEach(() => setLegacyDocumentStorage(null));
  it('deletes the stored prescription and order objects after the commit', async () => {
    const mem = new InMemoryDocumentStorage();
    await mem.put('legacy/prescriptions/a', Buffer.from('%PDF-1.4'), {
      contentType: 'application/pdf',
    });
    await mem.put('legacy/orders/b', Buffer.from('%PDF-1.4'), {
      contentType: 'application/pdf',
    });
    await mem.put('legacy/other/c', Buffer.from('%PDF-1.4'), {
      contentType: 'application/pdf',
    });
    setLegacyDocumentStorage(mem);
    const { svc } = build({
      user: { id: 'u1', role: 'PATIENT', patient: { id: 'p1' } },
      legacyKeys: [{ k: 'legacy/prescriptions/a' }, { k: 'legacy/orders/b' }],
    });
    await svc.deleteMyAccount('u1');
    expect([...mem.objects.keys()]).toEqual(['legacy/other/c']);
  });
});
