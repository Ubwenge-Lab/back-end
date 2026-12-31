import 'reflect-metadata';
import { OrdersService } from './orders.service';

function build(status: string, prescriptionId: string | null = 'rx1') {
  const order = {
    id: 'o1',
    patientId: 'pat1',
    pharmacyId: 'ph1',
    branchId: 'b1',
    orderNumber: 'N1',
    status,
    prescriptionId,
    orderItems: [{ medicationId: 'm1', quantity: 2 }],
    pharmacy: { name: 'P' },
  };
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx: any = {
    order: {
      updateMany,
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...order, status: 'CANCELLED' }),
    },
    medication: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma: any = {
    order: {
      findUnique: jest.fn().mockResolvedValue(order),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ ...order, status: 'CANCELLED' }),
    },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const svc: any = new OrdersService(
    prisma,
    { findByUserId: jest.fn().mockResolvedValue({ id: 'pat1' }) } as any,
    { findByUserId: jest.fn().mockResolvedValue({ id: 'ph1' }) } as any,
    {} as any,
    { create: jest.fn().mockResolvedValue({}) } as any,
    {} as any,
  );
  return { svc, updateMany };
}

describe('cancelled orders release their prescription', () => {
  it.each(['PENDING', 'ACCEPTED'])(
    'patient cancel from %s nulls prescriptionId and keeps it in releasedPrescriptionId, in the same update',
    async (status) => {
      const { svc, updateMany } = build(status);
      await svc.cancel('o1', 'u1', { cancellationReason: 'x' });
      const data = updateMany.mock.calls[0][0].data;
      expect(data).toMatchObject({
        status: 'CANCELLED',
        prescriptionId: null,
        releasedPrescriptionId: 'rx1',
      });
    },
  );

  it.each(['PENDING', 'ACCEPTED', 'PREPARING'])(
    'pharmacy cancel from %s releases the prescription',
    async (status) => {
      const { svc, updateMany } = build(status);
      await svc.updateStatus('o1', 'u1', { status: 'CANCELLED' });
      expect(updateMany.mock.calls[0][0].data).toMatchObject({
        prescriptionId: null,
        releasedPrescriptionId: 'rx1',
      });
    },
  );

  it.each(['READY_FOR_PICKUP', 'OUT_FOR_DELIVERY'])(
    'pharmacy cancel from %s keeps the prescription burned (medicine may have left)',
    async (status) => {
      const { svc, updateMany } = build(status);
      await svc.updateStatus('o1', 'u1', { status: 'CANCELLED' });
      const data = updateMany.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('prescriptionId');
      expect(data).not.toHaveProperty('releasedPrescriptionId');
    },
  );

  it('does not touch prescription columns for non-cancel transitions or orders without a prescription', async () => {
    const a = build('PENDING');
    await a.svc.updateStatus('o1', 'u1', { status: 'ACCEPTED' });
    expect(a.updateMany.mock.calls[0][0].data).not.toHaveProperty('prescriptionId');
    const b = build('PENDING', null);
    await b.svc.cancel('o1', 'u1', {});
    expect(b.updateMany.mock.calls[0][0].data).not.toHaveProperty('prescriptionId');
  });
});
