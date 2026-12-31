import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { OrdersService } from './orders.service';

const dto = (over: any = {}): any => ({
  pharmacyId: 'ph1',
  branchId: 'b1',
  type: 'PICKUP',
  paymentMethod: 'CASH',
  items: [{ medicationId: 'm1', quantity: 1 }],
  ...over,
});

function build(branch: any) {
  const prisma: any = {
    branch: { findUnique: jest.fn().mockResolvedValue(branch) },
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
  return { svc, prisma, notifications };
}

describe('OrdersService.create branch/pharmacy tenancy (no prescription)', () => {
  it('accepts a branch of the named pharmacy', async () => {
    const { svc, prisma } = build({ pharmacyId: 'ph1' });
    await expect(svc.create('u1', dto())).resolves.toMatchObject({ id: 'o1' });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('400 when the branch belongs to another pharmacy; nothing is written or notified', async () => {
    const { svc, prisma, notifications } = build({ pharmacyId: 'phX' });
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('404 when the branch does not exist', async () => {
    const { svc, prisma } = build(null);
    await expect(svc.create('u1', dto())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
