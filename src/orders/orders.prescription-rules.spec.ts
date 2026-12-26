import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { OrdersService } from './orders.service';

const rx = (over: any = {}) => ({
  id: 'rx1',
  patientId: 'pat1',
  status: 'APPROVED',
  branchId: 'b1',
  prescriptionMedications: [{ matchedMedicationId: 'm1', quantity: 2 }],
  ...over,
});
const dto = (over: any = {}): any => ({
  pharmacyId: 'ph1',
  branchId: 'b1',
  type: 'PICKUP',
  paymentMethod: 'CASH',
  prescriptionId: 'rx1',
  items: [{ medicationId: 'm1', quantity: 2 }],
  ...over,
});

function build(
  opts: { rx?: any; used?: any; branch?: any; rxMeds?: any[] } = {},
) {
  const prisma: any = {
    prescription: {
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.rx === undefined ? rx() : opts.rx),
    },
    order: { findFirst: jest.fn().mockResolvedValue(opts.used ?? null) },
    branch: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.branch === undefined ? { pharmacyId: 'ph1' } : opts.branch,
        ),
    },
    medication: {
      findMany: jest
        .fn()
        .mockResolvedValue(opts.rxMeds ?? [{ id: 'm1', name: 'Amoxicillin' }]),
    },
    $transaction: jest.fn().mockResolvedValue({ id: 'o1', orderNumber: 'N1' }),
  };
  const patients: any = {
    findByUserId: jest
      .fn()
      .mockResolvedValue({ id: 'pat1', firstName: 'A', lastName: 'B' }),
  };
  const pharmacies: any = {
    findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
  };
  const notifications: any = { create: jest.fn().mockResolvedValue({}) };
  const svc: any = new OrdersService(
    prisma,
    patients,
    pharmacies,
    notifications,
    {} as any,
    {} as any,
  );
  return { svc, prisma };
}

describe('OrdersService.create prescription rules', () => {
  it('accepts an approved prescription for its own branch and listed items', async () => {
    const { svc, prisma } = build();
    await expect(svc.create('u1', dto())).resolves.toMatchObject({ id: 'o1' });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('409 when the prescription already has an order (reuse), before any stock is touched', async () => {
    const { svc, prisma } = build({ used: { id: 'o0' } });
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('409 when a concurrent order wins the unique index on prescriptionId', async () => {
    const { svc, prisma } = build();
    prisma.$transaction.mockRejectedValue({
      code: 'P2002',
      meta: { target: ['prescriptionId'] },
    });
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('400 when ordering from a different branch than the one the prescription was sent to', async () => {
    const { svc, prisma } = build();
    await expect(
      svc.create('u1', dto({ branchId: 'b2' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('400 when the branch does not belong to the stated pharmacy', async () => {
    const { svc } = build({ branch: { pharmacyId: 'phX' } });
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('400 for a prescription-only item that is not on the prescription', async () => {
    const { svc } = build({ rxMeds: [{ id: 'm9', name: 'Morphine' }] });
    await expect(
      svc.create('u1', dto({ items: [{ medicationId: 'm9', quantity: 1 }] })),
    ).rejects.toThrow('Morphine is not on this prescription');
  });

  it('400 when the ordered quantity exceeds the prescribed quantity', async () => {
    const { svc } = build();
    await expect(
      svc.create('u1', dto({ items: [{ medicationId: 'm1', quantity: 3 }] })),
    ).rejects.toThrow('prescribed quantity is 2');
  });

  it('a prescription without a branch keeps the older rules (only used-check applies)', async () => {
    const { svc, prisma } = build({
      rx: rx({ branchId: null, prescriptionMedications: [] }),
    });
    await expect(
      svc.create('u1', dto({ branchId: 'b2' })),
    ).resolves.toBeDefined();
    expect(prisma.medication.findMany).not.toHaveBeenCalled();
  });

  it('still refuses a prescription that is not approved', async () => {
    const { svc } = build({ rx: rx({ status: 'PENDING' }) });
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  describe('doctor-issued (branchless) prescriptions', () => {
    const doctorRx = (lines: any[]) =>
      rx({ branchId: null, doctorId: 'd1', prescriptionMedications: lines });

    it('accepts the suggested branch with a pharmacy line', async () => {
      const { svc } = build({
        rx: doctorRx([
          {
            matchedMedicationId: 'm1',
            quantity: 2,
            isHospitalMed: false,
            dispenseStatus: 'PENDING',
          },
        ]),
      });
      await expect(
        svc.create('u1', dto({ branchId: 'bSuggested' })),
      ).resolves.toMatchObject({ id: 'o1' });
    });

    it('400 for a prescription-only item that only a hospital-dispensed line covers', async () => {
      const { svc, prisma } = build({
        rx: doctorRx([
          {
            matchedMedicationId: 'm1',
            quantity: 2,
            isHospitalMed: true,
            dispenseStatus: 'HOSPITAL_DISPENSED',
          },
        ]),
      });
      await expect(svc.create('u1', dto())).rejects.toThrow(
        'Amoxicillin is not on this prescription',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('400 for a prescription-only item not on a doctor prescription at all', async () => {
      const { svc } = build({
        rx: doctorRx([]),
      });
      await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('400 when over the prescribed quantity', async () => {
      const { svc } = build({
        rx: doctorRx([
          {
            matchedMedicationId: 'm1',
            quantity: 2,
            isHospitalMed: false,
            dispenseStatus: 'PENDING',
          },
        ]),
      });
      await expect(
        svc.create('u1', dto({ items: [{ medicationId: 'm1', quantity: 3 }] })),
      ).rejects.toThrow('prescribed quantity is 2');
    });

    describe('expiry (7 days from issue)', () => {
      const line = {
        matchedMedicationId: 'm1',
        quantity: 2,
        isHospitalMed: false,
        dispenseStatus: 'PENDING',
      };
      const ago = (days: number) =>
        new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      it('400 with a clear message when expired; nothing is touched', async () => {
        const { svc, prisma } = build({
          rx: { ...doctorRx([line]), createdAt: ago(8) },
        });
        await expect(svc.create('u1', dto())).rejects.toThrow(
          'This prescription has expired. Ask your doctor for a new one.',
        );
        await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('accepts one issued 6 days ago', async () => {
        const { svc } = build({
          rx: { ...doctorRx([line]), createdAt: ago(6) },
        });
        await expect(svc.create('u1', dto())).resolves.toMatchObject({
          id: 'o1',
        });
      });

      it('an already-used expired prescription still answers 409', async () => {
        const { svc } = build({
          rx: { ...doctorRx([line]), createdAt: ago(30) },
          used: { id: 'o0' },
        });
        await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
          ConflictException,
        );
      });

      it('a scan request (no doctor) never expires', async () => {
        const { svc } = build({ rx: rx({ createdAt: ago(400) }) });
        await expect(svc.create('u1', dto())).resolves.toBeDefined();
      });
    });
  });
});
