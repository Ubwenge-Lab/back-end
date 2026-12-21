import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PrescriptionRequestsService } from './prescription-requests.service';

const BRANCH_OK = {
  id: 'b1',
  name: 'Main',
  managerId: 'mgr1',
  isActive: true,
  branchStatus: 'APPROVED',
  pharmacy: { status: 'APPROVED' },
};
const rxRow = (over: any = {}) => ({
  id: 'rx1',
  status: 'PENDING',
  rejectionReason: null,
  reviewedAt: null,
  createdAt: new Date('2026-12-21T10:00:00Z'),
  branchId: 'b1',
  scans: [{ id: 's1' }],
  prescriptionMedications: [],
  order: null,
  ...over,
});

function build(
  opts: {
    scan?: any;
    branch?: any;
    linkCount?: number;
    rows?: any[];
    existing?: any;
    scanAfter?: any;
    staff?: any[];
    notifyFails?: boolean;
  } = {},
) {
  const tx: any = {
    prescription: { create: jest.fn().mockResolvedValue({ id: 'rx1' }) },
    prescriptionScan: {
      updateMany: jest.fn().mockResolvedValue({ count: opts.linkCount ?? 1 }),
    },
  };
  const prisma: any = {
    prescriptionScan: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          opts.scan === undefined
            ? { id: 's1', prescriptionId: null }
            : opts.scan,
        ),
      findUnique: jest.fn().mockResolvedValue(opts.scanAfter ?? null),
    },
    branch: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.branch === undefined ? BRANCH_OK : opts.branch),
      findMany: jest
        .fn()
        .mockResolvedValue([
          {
            id: 'b1',
            name: 'Main',
            address: 'KG 1',
            pharmacyId: 'ph1',
            pharmacy: { name: 'MedPlus' },
          },
        ]),
    },
    prescription: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          opts.existing === undefined ? rxRow() : opts.existing,
        ),
      findMany: jest.fn().mockResolvedValue(opts.rows ?? [rxRow()]),
    },
    staff: {
      findMany: jest
        .fn()
        .mockResolvedValue(opts.staff ?? [{ userId: 'ph-u1' }, { userId: 'ph-u2' }]),
    },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };
  const notifications: any = {
    create: opts.notifyFails
      ? jest.fn().mockRejectedValue(new Error('ws down'))
      : jest.fn().mockResolvedValue({}),
  };
  const patients: any = {
    findByUserId: jest.fn().mockResolvedValue({ id: 'pat1' }),
  };
  return {
    svc: new PrescriptionRequestsService(prisma, patients, notifications),
    notifications,
    prisma,
    tx,
    patients,
  };
}

const dto: any = { scanId: 's1', branchId: 'b1', notes: ' please ' };

describe('PrescriptionRequestsService.create notifications', () => {
  it('notifies the branch pharmacists and manager once for a new request, without patient data', async () => {
    const { svc, prisma, notifications } = build();
    await svc.create('u1', dto);
    expect(prisma.staff.findMany).toHaveBeenCalledWith({
      where: { branchId: 'b1', status: 'ACTIVE', user: { role: 'PHARMACIST' } },
      select: { userId: true },
    });
    const calls = notifications.create.mock.calls.map((c: any[]) => c[0]);
    expect(calls.map((c: any) => c.userId).sort()).toEqual([
      'mgr1',
      'ph-u1',
      'ph-u2',
    ]);
    for (const c of calls) {
      expect(c.type).toBe('PRESCRIPTION_REQUEST_RECEIVED');
      expect(c.title).toBe('New prescription request');
      expect(c.message).toBe(
        'A new prescription request is waiting for review at Main.',
      );
    }
  });

  it('does not notify the same user twice (manager who is also staff)', async () => {
    const { svc, notifications } = build({ staff: [{ userId: 'mgr1' }] });
    await svc.create('u1', dto);
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it('a replay (scan already attached) does not notify', async () => {
    const { svc, notifications } = build({
      scan: { id: 's1', prescriptionId: 'rx1' },
    });
    await svc.create('u1', dto);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('a request that loses the race on the scan does not notify', async () => {
    const { svc, notifications } = build({
      linkCount: 0,
      scanAfter: { prescriptionId: 'rx1' },
    });
    await svc.create('u1', dto);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('a notification failure does not fail the request', async () => {
    const { svc } = build({ notifyFails: true });
    await expect(svc.create('u1', dto)).resolves.toBeDefined();
  });
});

describe('PrescriptionRequestsService.create', () => {
  it('creates a PENDING prescription tagged with the branch and links the scan, in one transaction', async () => {
    const { svc, prisma, tx } = build();
    const out: any = await svc.create('u1', dto);
    expect(prisma.prescriptionScan.findFirst.mock.calls[0][0].where).toEqual({
      id: 's1',
      patientId: 'pat1',
      deletedAt: null,
    });
    expect(tx.prescription.create.mock.calls[0][0].data).toMatchObject({
      patientId: 'pat1',
      branchId: 'b1',
      status: 'PENDING',
      notes: 'please',
    });
    expect(
      tx.prescription.create.mock.calls[0][0].data.fileUrl,
    ).toBeUndefined();
    expect(tx.prescriptionScan.updateMany).toHaveBeenCalledWith({
      where: { id: 's1', prescriptionId: null, deletedAt: null },
      data: { prescriptionId: 'rx1' },
    });
    expect(out).toMatchObject({
      id: 'rx1',
      status: 'PENDING',
      rejectionReason: null,
      scanIds: ['s1'],
      canOrder: false,
      branch: { id: 'b1', pharmacyName: 'MedPlus' },
    });
  });

  it("404 for a scan that is not the caller's, deleted or unknown (no tenant hint)", async () => {
    const { svc, prisma } = build({ scan: null });
    await expect(svc.create('u1', dto)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', null],
    ['inactive', { ...BRANCH_OK, isActive: false }],
    ['not approved', { ...BRANCH_OK, branchStatus: 'PENDING' }],
    [
      'pharmacy not approved',
      { ...BRANCH_OK, pharmacy: { status: 'PENDING' } },
    ],
  ])('404 for a %s branch', async (_n, branch) => {
    const { svc, prisma } = build({ branch });
    await expect(svc.create('u1', dto)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('is idempotent: same scan and same branch returns the existing request without creating', async () => {
    const { svc, prisma } = build({
      scan: { id: 's1', prescriptionId: 'rx1' },
    });
    const out: any = await svc.create('u1', dto);
    expect(out.id).toBe('rx1');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('409 when the scan is already attached to a request for another branch', async () => {
    const { svc } = build({
      scan: { id: 's1', prescriptionId: 'rx1' },
      existing: rxRow({ branchId: 'other' }),
    });
    await expect(svc.create('u1', dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('409 when the scan is attached to a rejected request (upload a new scan)', async () => {
    const { svc } = build({
      scan: { id: 's1', prescriptionId: 'rx1' },
      existing: rxRow({ status: 'REJECTED' }),
    });
    await expect(svc.create('u1', dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("409 when the scan is attached to a prescription that is not the caller's view of it", async () => {
    const { svc } = build({
      scan: { id: 's1', prescriptionId: 'rx9' },
      existing: null,
    });
    await expect(svc.create('u1', dto)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('a concurrent request that wins the scan makes the loser replay the winner', async () => {
    const { svc } = build({
      linkCount: 0,
      scanAfter: { prescriptionId: 'rx1' },
    });
    const out: any = await svc.create('u1', dto);
    expect(out.id).toBe('rx1');
  });
});

describe('PrescriptionRequestsService.listMine', () => {
  it('scopes to the caller, selects explicit fields only and reports canOrder', async () => {
    const { svc, prisma } = build({
      rows: [
        rxRow({ id: 'a', status: 'APPROVED' }),
        rxRow({
          id: 'b',
          status: 'APPROVED',
          order: { id: 'o1', orderNumber: 'N1', status: 'PENDING' },
        }),
        rxRow({ id: 'c', status: 'REJECTED', rejectionReason: 'Illegible' }),
        rxRow({ id: 'd', branchId: null }),
      ],
    });
    const out: any[] = await svc.listMine('u1');
    const q = prisma.prescription.findMany.mock.calls[0][0];
    expect(q.where).toEqual({ patientId: 'pat1' });
    expect(q.include).toBeUndefined();
    expect(q.select.fileUrl).toBeUndefined();
    expect(JSON.stringify(q.select)).not.toContain('"user"');
    expect(out.map((r) => r.canOrder)).toEqual([true, false, false, false]);
    expect(out[2]).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Illegible',
    });
    expect(out[3].branch).toBeNull();
    expect(out[0]).not.toHaveProperty('fileUrl');
  });

  it('filters by a valid status and rejects an unknown one', async () => {
    const { svc, prisma } = build();
    await svc.listMine('u1', 'APPROVED');
    expect(prisma.prescription.findMany.mock.calls[0][0].where).toEqual({
      patientId: 'pat1',
      status: 'APPROVED',
    });
    await expect(svc.listMine('u1', 'NOPE')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
