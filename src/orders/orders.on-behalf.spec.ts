import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { OrdersService } from './orders.service';

const dto = (over: any = {}): any => ({
  pharmacyId: 'ph1',
  branchId: 'b1',
  patientId: 'pat1',
  type: 'PICKUP',
  paymentMethod: 'CASH',
  items: [{ medicationId: 'm1', quantity: 1 }],
  ...over,
});

function build() {
  const prisma: any = {
    patient: { findUnique: jest.fn().mockResolvedValue({ id: 'pat1' }) },
    pharmacy: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.userId === 'owner1' ? { id: 'ph1' } : null,
      ),
    },
    branch: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn().mockResolvedValue(null), // stops the flow right after the check
    },
    staff: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.userId === 'cash1'
          ? { branch: { id: 'b1', pharmacyId: 'ph1' } }
          : where.userId === 'cash2'
            ? { branch: { id: 'b9', pharmacyId: 'ph9' } }
            : null,
      ),
    },
    prescription: { findUnique: jest.fn() },
    doctor: { findFirst: jest.fn().mockResolvedValue(null) },
    hospital: { findFirst: jest.fn().mockResolvedValue(null) },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const patients: any = {
    findByUserId: jest.fn().mockRejectedValue(new Error('not a patient')),
  };
  const pharmacies: any = {
    findById: jest.fn().mockResolvedValue({ id: 'ph1', status: 'APPROVED' }),
  };
  const svc: any = new OrdersService(
    prisma,
    patients,
    pharmacies,
    { create: jest.fn() } as any,
    {} as any,
    {} as any,
  );
  return { svc, prisma };
}

// Reaching "Branch not found" means the on-behalf check passed.
const PASSED = 'Branch not found';

describe('OrdersService.create on behalf of a patient', () => {
  it('staff of the pharmacy branch may place the order', async () => {
    const { svc } = build();
    await expect(svc.create('cash1', dto())).rejects.toThrow(PASSED);
  });

  it('the pharmacy owner may place the order', async () => {
    const { svc } = build();
    await expect(svc.create('owner1', dto())).rejects.toThrow(PASSED);
  });

  it('staff of another pharmacy are refused (403)', async () => {
    const { svc } = build();
    await expect(svc.create('cash2', dto())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('staff of another branch of the same pharmacy are refused', async () => {
    const { svc } = build();
    await expect(
      svc.create('cash1', dto({ branchId: 'b2' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a caller with no pharmacy or hospital link is refused', async () => {
    const { svc } = build();
    await expect(svc.create('nobody', dto())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('the issuing doctor may order for the prescription, an unrelated doctor may not', async () => {
    const { svc, prisma } = build();
    prisma.prescription.findUnique.mockResolvedValue({
      id: 'rx1',
      patientId: 'pat1',
      status: 'APPROVED',
      doctorId: 'doc1',
      hospitalId: 'h1',
      prescriptionMedications: [],
    });
    prisma.doctor.findFirst.mockResolvedValueOnce(null);
    await expect(
      svc.create('stranger', dto({ prescriptionId: 'rx1' })),
    ).rejects.toBeInstanceOf(ForbiddenException);

    prisma.doctor.findFirst.mockResolvedValue({ hospitalId: 'h1' });
    await expect(
      svc.create('doc-user', dto({ prescriptionId: 'rx1' })),
    ).rejects.not.toBeInstanceOf(ForbiddenException);
  });
});
