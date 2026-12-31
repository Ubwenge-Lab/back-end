import { NotificationsService } from './notifications.service';

/** In-memory fake of just the prisma surface create() touches. */
function build() {
  const rows: any[] = [];
  const prisma: any = {
    pharmacy: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'ph1' ? { userId: 'owner' } : null,
      ),
    },
    branch: {
      findMany: jest.fn(async ({ where }: any) =>
        where.pharmacyId === 'ph1' && (!where.id || where.id === 'b1')
          ? [{ managerId: 'mgr' }]
          : [],
      ),
    },
    staff: {
      findMany: jest.fn(async ({ where }: any) =>
        where.branchId === 'b1' ? [{ userId: 'rx1' }, { userId: 'mgr' }] : [],
      ),
    },
    patient: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'pt1' ? { userId: 'patientUser' } : null,
      ),
    },
    notification: {
      create: jest.fn(async ({ data }: any) => {
        const r = { id: `n${rows.length}`, ...data };
        rows.push(r);
        return r;
      }),
    },
  };
  const gateway: any = { sendNotificationToUser: jest.fn() };
  const svc = new NotificationsService(prisma, gateway, {} as any);
  const inbox = (u: string) => rows.filter((r) => r.userId === u);
  return { svc, prisma, gateway, rows, inbox };
}

describe('NotificationsService.create delivery', () => {
  it('stores the optional structured data additively, and nothing when absent', async () => {
    const { svc, rows } = build();
    await svc.create({ userId: 'u1', type: 'X', title: 't', message: 'm', data: { hospitalName: 'CHUK' } });
    await svc.create({ userId: 'u2', type: 'X', title: 't', message: 'm' });
    expect(rows[0].data).toEqual({ hospitalName: 'CHUK' });
    expect('data' in rows[1]).toBe(false);
  });

  it('delivers a pharmacy order notification to owner, manager and branch pharmacist only (deduped)', async () => {
    const { svc, rows, inbox, gateway } = build();
    await svc.create({
      pharmacyId: 'ph1',
      branchId: 'b1',
      orderId: 'o1',
      type: 'ORDER_PLACED',
      title: 't',
      message: 'm',
    });
    expect(rows.map((r) => r.userId).sort()).toEqual(['mgr', 'owner', 'rx1']);
    expect(inbox('mgr')).toHaveLength(1);
    expect(inbox('patientUser')).toHaveLength(0);
    expect(inbox('stranger')).toHaveLength(0);
    expect(
      rows.every((r) => r.pharmacyId === 'ph1' && r.orderId === 'o1'),
    ).toBe(true);
    expect(gateway.sendNotificationToUser).toHaveBeenCalledTimes(3);
  });

  it('delivers a patient status change to the patient user only', async () => {
    const { svc, rows, inbox } = build();
    await svc.create({
      patientId: 'pt1',
      orderId: 'o1',
      type: 'ORDER_CANCELLED',
      title: 't',
      message: 'm',
    });
    expect(rows).toHaveLength(1);
    expect(inbox('patientUser')).toHaveLength(1);
    expect(inbox('owner')).toHaveLength(0);
    expect(rows[0].patientId).toBe('pt1');
  });

  it('keeps userId notifications working', async () => {
    const { svc, rows } = build();
    await svc.create({
      userId: 'u9',
      type: 'LOW_STOCK',
      title: 't',
      message: 'm',
    });
    expect(rows.map((r) => r.userId)).toEqual(['u9']);
  });

  it('never throws and creates nothing when the owner cannot be resolved', async () => {
    const { svc, rows } = build();
    await expect(
      svc.create({
        patientId: 'missing',
        type: 'ORDER_PLACED',
        title: 't',
        message: 'm',
      }),
    ).resolves.toBeNull();
    expect(rows).toHaveLength(0);
  });

  it('never throws when the database fails', async () => {
    const { svc, prisma } = build();
    prisma.notification.create.mockRejectedValue(new Error('boom'));
    await expect(
      svc.create({ userId: 'u1', type: 'LOW_STOCK', title: 't', message: 'm' }),
    ).resolves.toBeNull();
  });

  it('stores the prescriptionId deep link (null when absent)', async () => {
    const { svc, rows } = build();
    await svc.create({
      patientId: 'pt1',
      prescriptionId: 'EVUZE-PRESC-2026-123456',
      type: 'PRESCRIPTION_READY',
      title: 't',
      message: 'm',
    });
    await svc.create({
      patientId: 'pt1',
      type: 'ORDER_PLACED',
      title: 't',
      message: 'm',
    });
    expect(rows.map((r) => r.prescriptionId)).toEqual([
      'EVUZE-PRESC-2026-123456',
      null,
    ]);
  });
});

describe('NotificationsService.create push hook', () => {
  it('calls PushService once per recipient with deep-link ids, and a failing push never fails create', async () => {
    const { prisma, gateway } = build();
    const push: any = { notifyUser: jest.fn().mockRejectedValue(new Error('x')) };
    const svc = new NotificationsService(prisma, gateway, {} as any, push);
    const n = await svc.create({
      userId: 'u1',
      type: 'APPOINTMENT_REMINDER',
      title: 't',
      message: 'm',
      appointmentId: 'a1',
      pushParams: { variant: 'h24', time: '09:00 (UTC)' },
    });
    expect(n).not.toBeNull();
    expect(push.notifyUser).toHaveBeenCalledWith('u1', {
      type: 'APPOINTMENT_REMINDER',
      notificationId: n.id,
      appointmentId: 'a1',
      orderId: undefined,
      prescriptionId: undefined,
      params: { variant: 'h24', time: '09:00 (UTC)' },
    });
  });
});
