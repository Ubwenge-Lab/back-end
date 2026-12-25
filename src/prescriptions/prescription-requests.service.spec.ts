import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { PrescriptionRequestsService } from './prescription-requests.service';

// Pin "now" inside the 7-day window of the default fixtures (created 21 Dec 2026).
beforeAll(() => {
  jest.useFakeTimers({ now: new Date('2026-12-22T09:00:00Z') });
});
afterAll(() => {
  jest.useRealTimers();
});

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
    meds?: any[];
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
      findMany: jest.fn().mockResolvedValue([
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
    medication: { findMany: jest.fn().mockResolvedValue(opts.meds ?? []) },
    staff: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          opts.staff ?? [{ userId: 'ph-u1' }, { userId: 'ph-u2' }],
        ),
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
    // The doctor's account name is selected as a fallback; nothing else of it.
    const sel = JSON.stringify(q.select);
    for (const k of ['email', 'password', 'phone', 'refreshToken']) {
      expect(sel).not.toContain(k);
    }
    // 'a' is APPROVED with no order but has no orderable line: not orderable.
    expect(out.map((r) => r.canOrder)).toEqual([false, false, false, false]);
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

const doctorRow = (over: any = {}) =>
  rxRow({
    id: 'EVUZE-PRESC-2026-123456',
    status: 'APPROVED',
    branchId: null,
    doctorId: 'd1',
    doctor: {
      id: 'd1',
      firstName: 'Amina',
      lastName: 'Uwase',
      user: { firstName: null, lastName: null },
    },
    hospital: { id: 'h1', name: 'CHUK' },
    diagnosis: 'Hypertension',
    refillsAllowed: 2,
    refillsRemaining: 2,
    scans: [],
    prescriptionMedications: [
      {
        id: 'l1',
        medicationName: 'Amoxicillin 500mg',
        dosage: '1 capsule',
        frequency: '3 times daily',
        duration: '7 days',
        quantity: 21,
        matchedMedicationId: null,
        available: true,
        dispenseStatus: 'HOSPITAL_DISPENSED',
        isHospitalMed: true,
        pharmacyId: null,
      },
    ],
    ...over,
  });

describe('PrescriptionRequestsService doctor-issued presentation (additive)', () => {
  it('adds source/doctor/hospital/diagnosis/refills/expiresAt and per-line fields', async () => {
    const { svc } = build({ rows: [doctorRow(), rxRow()] });
    const [doc, scan]: any[] = await svc.listMine('u1');
    expect(doc).toMatchObject({
      source: 'DOCTOR',
      doctor: { id: 'd1', name: 'Amina Uwase' },
      hospital: { id: 'h1', name: 'CHUK' },
      diagnosis: 'Hypertension',
      refillsAllowed: 2,
      refillsRemaining: 2,
      expiresAt: new Date('2026-12-28T10:00:00Z'),
      expired: false,
      branch: null,
    });
    expect(doc.items[0]).toEqual({
      id: 'l1',
      medicationName: 'Amoxicillin 500mg',
      dosage: '1 capsule',
      frequency: '3 times daily',
      duration: '7 days',
      quantity: 21,
      matchedMedicationId: null,
      available: true,
      instructions: '1 capsule, 3 times daily, for 7 days',
      schedule: { timesPerDay: 3, days: 7 },
      dispenseStatus: 'HOSPITAL_DISPENSED',
      isHospitalMed: true,
      pharmacyId: null,
      orderable: false,
    });
    // Scan-origin rows: nulls, never invented values.
    expect(scan).toMatchObject({
      source: 'SCAN',
      doctor: null,
      hospital: null,
      diagnosis: null,
      refillsAllowed: null,
      refillsRemaining: null,
      expiresAt: null,
      expired: false,
    });
  });

  it('keeps every pre-existing top-level key', async () => {
    const { svc } = build({ rows: [doctorRow()] });
    const [r]: any[] = await svc.listMine('u1');
    for (const k of [
      'id',
      'status',
      'rejectionReason',
      'reviewedAt',
      'createdAt',
      'branch',
      'scanIds',
      'items',
      'order',
      'canOrder',
    ]) {
      expect(r).toHaveProperty(k);
    }
  });

  it('falls back to the account name, then to a generic label', async () => {
    const a = doctorRow({
      doctor: {
        id: 'd1',
        firstName: null,
        lastName: null,
        user: { firstName: 'Eric', lastName: 'K' },
      },
    });
    const b = doctorRow({
      doctor: { id: 'd1', firstName: null, lastName: null, user: null },
    });
    const { svc } = build({ rows: [a, b] });
    const out: any[] = await svc.listMine('u1');
    expect(out.map((r) => r.doctor.name)).toEqual(['Eric K', 'Your doctor']);
  });
});

describe('PrescriptionRequestsService.getMine (owner only)', () => {
  it('returns the same shape for the owner, scoped to the caller patient', async () => {
    const { svc, prisma } = build({ existing: doctorRow() });
    const out: any = await svc.getMine('u1', 'EVUZE-PRESC-2026-123456');
    expect(prisma.prescription.findFirst.mock.calls[0][0].where).toEqual({
      id: 'EVUZE-PRESC-2026-123456',
      patientId: 'pat1',
    });
    expect(out.source).toBe('DOCTOR');
    expect(out.diagnosis).toBe('Hypertension');
  });

  it('accepts a seeded version-0 UUID', async () => {
    const { svc, prisma } = build({ existing: rxRow() });
    await svc.getMine('u1', '70000000-0000-0000-0001-000000000000');
    expect(prisma.prescription.findFirst).toHaveBeenCalled();
  });

  it("404s someone else's or unknown id (no 403)", async () => {
    const { svc } = build({ existing: null });
    await expect(
      svc.getMine('u1', 'EVUZE-PRESC-2026-999999'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s a malformed id without querying', async () => {
    const { svc, prisma } = build();
    await expect(svc.getMine('u1', "x'; drop--%20")).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.prescription.findFirst).not.toHaveBeenCalled();
  });
});

const stockM = (over: any = {}) => ({
  id: 'm1',
  pharmacyId: 'ph1',
  branchId: 'b1',
  quantity: 50,
  branch: {
    isActive: true,
    branchStatus: 'APPROVED',
    pharmacy: { id: 'ph1', name: 'MedPlus', status: 'APPROVED' },
  },
  ...over,
});
const line = (id: string, over: any = {}) => ({
  id,
  medicationName: id,
  dosage: null,
  frequency: null,
  duration: null,
  quantity: 2,
  matchedMedicationId: 'm1',
  available: true,
  dispenseStatus: 'PENDING',
  isHospitalMed: false,
  pharmacyId: 'ph1',
  ...over,
});
const hospLine = (id: string) =>
  line(id, {
    matchedMedicationId: null,
    isHospitalMed: true,
    dispenseStatus: 'HOSPITAL_DISPENSED',
    pharmacyId: null,
  });

describe('canOrder is honest + suggestedPharmacy', () => {
  const run = async (row: any, meds: any[]) => {
    const { svc, prisma } = build({ rows: [row], meds });
    const [out]: any[] = await svc.listMine('u1');
    return { out, prisma };
  };

  it('false when every line is hospital-dispensed (and no stock lookup is needed)', async () => {
    const { out, prisma } = await run(
      doctorRow({ prescriptionMedications: [hospLine('h1'), hospLine('h2')] }),
      [],
    );
    expect(out.canOrder).toBe(false);
    expect(out.suggestedPharmacy).toBeNull();
    expect(out.items.every((i: any) => i.orderable === false)).toBe(true);
    expect(prisma.medication.findMany).not.toHaveBeenCalled();
  });

  it('true for a mixed prescription; only the pharmacy line is orderable', async () => {
    const { out } = await run(
      doctorRow({ prescriptionMedications: [hospLine('h1'), line('p1')] }),
      [stockM()],
    );
    expect(out.canOrder).toBe(true);
    expect(out.suggestedPharmacy).toEqual({
      pharmacyId: 'ph1',
      branchId: 'b1',
      name: 'MedPlus',
    });
    expect(out.items.map((i: any) => i.orderable)).toEqual([false, true]);
  });

  it.each([
    ['PENDING status', { status: 'PENDING' }],
    ['REJECTED status', { status: 'REJECTED' }],
    [
      'an existing order',
      { order: { id: 'o', orderNumber: 'N', status: 'PENDING' } },
    ],
  ])('false with %s', async (_n, over) => {
    const { out } = await run(
      doctorRow({ prescriptionMedications: [line('p1')], ...over }),
      [stockM()],
    );
    expect(out.canOrder).toBe(false);
    expect(out.suggestedPharmacy).toBeNull();
  });

  it.each([
    ['stock below the line quantity', stockM({ quantity: 1 })],
    [
      'an unapproved pharmacy',
      stockM({
        branch: {
          isActive: true,
          branchStatus: 'APPROVED',
          pharmacy: { id: 'ph1', name: 'X', status: 'PENDING' },
        },
      }),
    ],
    [
      'an inactive branch',
      stockM({
        branch: {
          isActive: false,
          branchStatus: 'APPROVED',
          pharmacy: { id: 'ph1', name: 'X', status: 'APPROVED' },
        },
      }),
    ],
    [
      'stock of another pharmacy than the line names',
      stockM({
        pharmacyId: 'ph2',
        branch: {
          isActive: true,
          branchStatus: 'APPROVED',
          pharmacy: { id: 'ph2', name: 'Y', status: 'APPROVED' },
        },
      }),
    ],
  ])('false when the matched stock has %s', async (_n, m) => {
    const { out } = await run(
      doctorRow({ prescriptionMedications: [line('p1')] }),
      [m],
    );
    expect(out.canOrder).toBe(false);
  });

  it('suggestedPharmacy: most lines wins; ties break on pharmacyId then branchId', async () => {
    const mk = (id: string, ph: string, br: string) =>
      stockM({
        id,
        pharmacyId: ph,
        branchId: br,
        branch: {
          isActive: true,
          branchStatus: 'APPROVED',
          pharmacy: { id: ph, name: `N-${ph}`, status: 'APPROVED' },
        },
      });
    const lines = [
      line('a', { matchedMedicationId: 'mA', pharmacyId: 'phB' }),
      line('b', { matchedMedicationId: 'mB', pharmacyId: 'phB' }),
      line('c', { matchedMedicationId: 'mC', pharmacyId: 'phA' }),
    ];
    const meds = [
      mk('mA', 'phB', 'b1'),
      mk('mB', 'phB', 'b1'),
      mk('mC', 'phA', 'b9'),
    ];
    const { out } = await run(
      doctorRow({ prescriptionMedications: lines }),
      meds,
    );
    expect(out.suggestedPharmacy).toEqual({
      pharmacyId: 'phB',
      branchId: 'b1',
      name: 'N-phB',
    });
    expect(out.items.map((i: any) => i.orderable)).toEqual([true, true, false]);

    // tie 1 vs 1: lowest pharmacyId wins, regardless of row order
    const tie = [
      lines[2],
      line('d', { matchedMedicationId: 'mA', pharmacyId: 'phB' }),
    ];
    const r1 = await run(doctorRow({ prescriptionMedications: tie }), meds);
    const r2 = await run(
      doctorRow({ prescriptionMedications: [...tie].reverse() }),
      [...meds].reverse(),
    );
    expect(r1.out.suggestedPharmacy.pharmacyId).toBe('phA');
    expect(r2.out.suggestedPharmacy).toEqual(r1.out.suggestedPharmacy);
  });

  it('a branch-bound (scan) request needs an orderable line at its own branch and has no suggestion', async () => {
    const ok = await run(
      rxRow({ status: 'APPROVED', prescriptionMedications: [line('p1')] }),
      [stockM()],
    );
    expect(ok.out.canOrder).toBe(true);
    expect(ok.out.suggestedPharmacy).toBeNull();
    const elsewhere = await run(
      rxRow({ status: 'APPROVED', prescriptionMedications: [line('p1')] }),
      [stockM({ branchId: 'other' })],
    );
    expect(elsewhere.out.canOrder).toBe(false);
  });
});

const geoStock = (id: string, ph: string, br: string, lat: any, lng: any) =>
  stockM({
    id,
    pharmacyId: ph,
    branchId: br,
    branch: {
      isActive: true,
      branchStatus: 'APPROVED',
      latitude: lat,
      longitude: lng,
      pharmacy: { id: ph, name: `N-${ph}`, status: 'APPROVED' },
    },
  });

describe('suggestedPharmacy with the caller position (in memory only)', () => {
  const KIGALI = { lat: -1.9441, lng: 30.0619 };
  const run = async (row: any, meds: any[], origin?: any) => {
    const { svc, prisma } = build({ rows: [row], meds });
    const [out]: any[] = await svc.listMine('u1', undefined, origin ?? null);
    return { out, prisma };
  };
  const near = geoStock('mN', 'phZ', 'bZ', -1.95, 30.06); // ~0.6 km
  const far = geoStock('mF', 'phA', 'bA', -1.6, 30.1); // ~38 km
  const row = (ids: string[]) =>
    doctorRow({
      prescriptionMedications: ids.map((m) =>
        line(`l-${m}`, { matchedMedicationId: m, pharmacyId: null }),
      ),
    });

  it('without coordinates keeps the deterministic rule and omits distanceKm', async () => {
    const { out } = await run(row(['mN', 'mF']), [near, far]);
    // tie 1 vs 1 -> lowest pharmacyId (phA), not the nearest
    expect(out.suggestedPharmacy).toEqual({
      pharmacyId: 'phA',
      branchId: 'bA',
      name: 'N-phA',
    });
    expect('distanceKm' in out.suggestedPharmacy).toBe(false);
  });

  it('with coordinates a tie goes to the nearest branch and reports distanceKm (1 decimal)', async () => {
    const { out } = await run(row(['mN', 'mF']), [near, far], KIGALI);
    expect(out.suggestedPharmacy).toMatchObject({
      pharmacyId: 'phZ',
      branchId: 'bZ',
    });
    expect(out.suggestedPharmacy.distanceKm).toBe(0.7);
    expect(Number.isInteger(out.suggestedPharmacy.distanceKm * 10)).toBe(true);
  });

  it('most lines still beats nearest', async () => {
    const far2 = geoStock('mF2', 'phA', 'bA', -1.6, 30.1);
    const { out } = await run(
      row(['mN', 'mF', 'mF2']),
      [near, far, far2],
      KIGALI,
    );
    expect(out.suggestedPharmacy).toMatchObject({
      pharmacyId: 'phA',
      branchId: 'bA',
    });
    expect(out.items.map((i: any) => i.orderable)).toEqual([false, true, true]);
  });

  it('a branch without coordinates ranks after one with; distanceKm is null for it', async () => {
    const noGeo = geoStock('mG', 'phA', 'bA', null, null);
    const withGeo = geoStock('mN', 'phZ', 'bZ', -1.95, 30.06);
    const a = await run(row(['mG', 'mN']), [noGeo, withGeo], KIGALI);
    expect(a.out.suggestedPharmacy.pharmacyId).toBe('phZ');
    const only = await run(row(['mG']), [noGeo], KIGALI);
    expect(only.out.suggestedPharmacy.distanceKm).toBeNull();
  });

  it('equal distances fall back to pharmacyId then branchId', async () => {
    const x = geoStock('m1', 'phB', 'b2', -1.95, 30.06);
    const y = geoStock('m2', 'phB', 'b1', -1.95, 30.06);
    const { out } = await run(row(['m1', 'm2']), [x, y], KIGALI);
    expect(out.suggestedPharmacy).toMatchObject({
      pharmacyId: 'phB',
      branchId: 'b1',
    });
  });

  it('privacy: the position is never written, cached or logged', async () => {
    const { Logger } = await import('@nestjs/common');
    const spies = [
      jest.spyOn(Logger.prototype, 'log'),
      jest.spyOn(Logger.prototype, 'warn'),
      jest.spyOn(Logger.prototype, 'error'),
      jest.spyOn(Logger.prototype, 'debug'),
      jest.spyOn(console, 'log').mockImplementation(() => undefined),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined),
    ];
    const { out, prisma } = await run(row(['mN', 'mF']), [near, far], {
      lat: -1.94412345,
      lng: 30.06198765,
    });
    expect(out.suggestedPharmacy.distanceKm).toBeDefined();
    for (const model of ['prescription', 'medication', 'branch', 'patient']) {
      for (const fn of ['create', 'update', 'updateMany', 'upsert']) {
        expect(prisma[model]?.[fn]?.mock?.calls ?? []).toHaveLength(0);
      }
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
    // the coordinates are not in any prisma query argument either
    const queried = JSON.stringify([
      prisma.prescription.findMany.mock.calls,
      prisma.medication.findMany.mock.calls,
      prisma.branch.findMany.mock.calls,
    ]);
    expect(queried).not.toMatch(/1\.9441|30\.0619/);
    for (const sp of spies) {
      expect(JSON.stringify(sp.mock.calls)).not.toMatch(/1\.9441|30\.0619/);
      sp.mockRestore();
    }
  });
});

describe('expiry of doctor-issued prescriptions (7 days)', () => {
  const orderableRow = (createdAt: string, over: any = {}) =>
    doctorRow({
      createdAt: new Date(createdAt),
      prescriptionMedications: [
        line('p1', { matchedMedicationId: 'm1', pharmacyId: null }),
      ],
      ...over,
    });
  const run = async (row: any) => {
    const { svc } = build({ rows: [row], meds: [stockM()] });
    return ((await svc.listMine('u1')) as any[])[0];
  };

  it('valid inside the window: expiresAt = issued + 7 days, expired false, orderable', async () => {
    const out = await run(orderableRow('2026-12-21T10:00:00Z'));
    expect(out.expiresAt).toEqual(new Date('2026-12-28T10:00:00Z'));
    expect(out.expired).toBe(false);
    expect(out.canOrder).toBe(true);
  });

  it('after the window: status stays APPROVED, expired true, canOrder false, nothing orderable, no suggestion', async () => {
    const out = await run(orderableRow('2026-12-10T10:00:00Z'));
    expect(out.status).toBe('APPROVED');
    expect(out.expired).toBe(true);
    expect(out.expiresAt).toEqual(new Date('2026-12-17T10:00:00Z'));
    expect(out.canOrder).toBe(false);
    expect(out.suggestedPharmacy).toBeNull();
    expect(out.items.every((i: any) => i.orderable === false)).toBe(true);
  });

  it('a prescription that already has an order is not reported as expired', async () => {
    const out = await run(
      orderableRow('2026-12-10T10:00:00Z', {
        order: { id: 'o1', orderNumber: 'N1', status: 'PENDING' },
      }),
    );
    expect(out.expired).toBe(false);
  });

  it('scan requests never expire', async () => {
    const out = await run(
      rxRow({
        status: 'APPROVED',
        createdAt: new Date('2025-01-01T00:00:00Z'),
        prescriptionMedications: [line('p1')],
      }),
    );
    expect(out.expiresAt).toBeNull();
    expect(out.expired).toBe(false);
    expect(out.canOrder).toBe(true);
  });

  it('PRESCRIPTION_VALIDITY_DAYS overrides the window', async () => {
    process.env.PRESCRIPTION_VALIDITY_DAYS = '30';
    try {
      const out = await run(orderableRow('2026-12-10T10:00:00Z'));
      expect(out.expiresAt).toEqual(new Date('2027-01-09T10:00:00Z'));
      expect(out.expired).toBe(false);
    } finally {
      delete process.env.PRESCRIPTION_VALIDITY_DAYS;
    }
  });
});

describe('per-line instructions', () => {
  it('returns the stored text when present, else the derived fallback', async () => {
    const row = doctorRow({
      prescriptionMedications: [
        line('a', {
          dosage: '1 tab',
          frequency: 'daily',
          duration: '5 days',
          instructions: '  After meals.  ',
        }),
        line('b', {
          dosage: '1 tab',
          frequency: 'daily',
          duration: '5 days',
          instructions: null,
        }),
        line('c', { instructions: '   ' }),
      ],
    });
    const { svc } = build({ rows: [row] });
    const [out]: any[] = await svc.listMine('u1');
    expect(out.items.map((i: any) => i.instructions)).toEqual([
      'After meals.',
      '1 tab, daily, for 5 days',
      null,
    ]);
  });
});
