import { DoctorsService } from './doctors.service';

describe('DoctorsService.remove (safe off-boarding)', () => {
  const FUTURE = new Date(Date.now() + 3 * 24 * 3600_000);
  const PAST = new Date(Date.now() - 3 * 24 * 3600_000);
  let calls: string[];
  let tx: any;
  let prisma: any;
  let notifications: any;
  let audit: any;
  let svc: DoctorsService;

  beforeEach(() => {
    calls = [];
    const rec = (n: string) =>
      jest.fn((arg: any) => {
        calls.push(`${n}:${JSON.stringify(arg)}`);
        return Promise.resolve({});
      });
    tx = {
      appointment: { updateMany: rec('appt.updateMany') },
      doctorLeave: { updateMany: rec('leave.updateMany') },
      doctor: { update: rec('doctor.update'), delete: rec('doctor.DELETE') },
      hospitalStaff: { updateMany: rec('hs.updateMany') },
      user: { update: rec('user.update'), delete: rec('user.DELETE') },
      authSession: { deleteMany: rec('session.deleteMany') },
    };
    prisma = {
      hospital: { findFirst: jest.fn().mockResolvedValue({ id: 'h1' }) },
      doctor: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'd1',
          userId: 'ud',
          hospitalId: 'h1',
          firstName: 'A',
          lastName: 'B',
        }),
        delete: jest.fn(),
      },
      appointment: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'a1',
            date: FUTURE,
            patient: { userId: 'p1' },
            hospitalInvoice: { paymentStatus: 'PAID' },
          },
          {
            id: 'a2',
            date: PAST,
            patient: { userId: 'p2' },
            hospitalInvoice: null,
          },
        ]),
      },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    notifications = { create: jest.fn().mockResolvedValue({}) };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    svc = new DoctorsService(prisma, notifications, audit);
  });

  it('cancels only future appointments, notifies patients, never deletes', async () => {
    const res = await svc.remove('admin', 'd1', { ip: '1.2.3.4' });
    expect(res.cancelledAppointments).toBe(1);
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a1'] } },
      data: { status: 'CANCELLED' },
    });
    expect(prisma.doctor.delete).not.toHaveBeenCalled();
    expect(tx.doctor.delete).not.toHaveBeenCalled();
    expect(tx.user.delete).not.toHaveBeenCalled();
    const patientNotes = notifications.create.mock.calls.filter(
      (c: any) => c[0].userId === 'p1',
    );
    expect(patientNotes).toHaveLength(1);
    expect(
      notifications.create.mock.calls.some((c: any) => c[0].userId === 'p2'),
    ).toBe(false);
  });

  it('deactivates the account, bumps tokenVersion, revokes sessions, audits', async () => {
    await svc.remove('admin', 'd1');
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: 'ud' },
      data: {
        isActive: false,
        refreshToken: null,
        tokenVersion: { increment: 1 },
      },
    });
    expect(tx.authSession.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'ud' },
    });
    expect(tx.hospitalStaff.updateMany).toHaveBeenCalledWith({
      where: { userId: 'ud' },
      data: { status: 'INACTIVE' },
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DOCTOR_REMOVED', targetId: 'd1' }),
    );
    // paid cancelled visit flags a manual refund review for the admin
    expect(
      notifications.create.mock.calls.some((c: any) => c[0].userId === 'admin'),
    ).toBe(true);
  });

  it('refuses a doctor of another hospital', async () => {
    prisma.doctor.findUnique.mockResolvedValue({
      id: 'd1',
      hospitalId: 'other',
    });
    await expect(svc.remove('admin', 'd1')).rejects.toThrow(/own hospital/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
