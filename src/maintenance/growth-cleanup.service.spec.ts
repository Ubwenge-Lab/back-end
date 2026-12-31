import { GrowthCleanupService, IDEMPOTENCY_KEY_TTL_MS } from './growth-cleanup.service';

const build = () => {
  const scanStorage: any = { isConfigured: () => false, remove: jest.fn() };
  const prisma: any = {
    orderIdempotencyKey: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
    appointmentIdempotencyKey: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    scanIdempotencyKey: { deleteMany: jest.fn().mockResolvedValue({ count: 4 }) },
    prescriptionScan: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    authSession: { deleteMany: jest.fn().mockResolvedValue({ count: 5 }) },
  };
  return { svc: new GrowthCleanupService(prisma, scanStorage), prisma, scanStorage };
};

describe('GrowthCleanupService', () => {
  const now = new Date('2026-12-17T12:00:00Z');

  it('deletes idempotency keys older than 24h and sessions expired before now', async () => {
    const { svc, prisma } = build();
    const res = await svc.run(now);
    expect(res).toEqual({ idempotencyKeys: 9, expiredSessions: 5 });
    expect(prisma.orderIdempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS) } },
    });
    for (const t of ['appointmentIdempotencyKey', 'scanIdempotencyKey']) {
      expect(prisma[t].deleteMany).toHaveBeenCalledWith({
        where: { createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS) } },
      });
    }
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: now } },
    });
  });

  it('one failing step does not stop the other and does not throw', async () => {
    const { svc, prisma } = build();
    prisma.orderIdempotencyKey.deleteMany.mockRejectedValue(new Error('boom secret'));
    const res = await svc.run(now);
    expect(res).toEqual({ idempotencyKeys: 6, expiredSessions: 5 });
    expect(prisma.authSession.deleteMany).toHaveBeenCalled();
  });

  it('a failing appointment or scan step does not stop the others', async () => {
    const { svc, prisma } = build();
    prisma.appointmentIdempotencyKey.deleteMany.mockRejectedValue(new Error('x'));
    prisma.scanIdempotencyKey.deleteMany.mockRejectedValue(new Error('y'));
    const res = await svc.run(now);
    expect(res).toEqual({ idempotencyKeys: 3, expiredSessions: 5 });
    expect(prisma.authSession.deleteMany).toHaveBeenCalled();
  });

  it('logs counts only', async () => {
    const { svc } = build();
    const spy = jest.spyOn((svc as any).logger, 'log').mockImplementation();
    await svc.run(now);
    expect(spy).toHaveBeenCalledWith(
      'growth cleanup: deleted 9 idempotency keys, 5 expired sessions',
    );
  });

  it('retries object removal for soft-deleted scans, deleting the row only when the object is gone', async () => {
    const { svc, prisma, scanStorage } = build();
    scanStorage.isConfigured = () => true;
    prisma.prescriptionScan.findMany.mockResolvedValue([
      { id: 'a', objectKey: 'k/a' },
      { id: 'b', objectKey: 'k/b' },
    ]);
    scanStorage.remove.mockImplementation(async (k: string) => {
      if (k === 'k/b') throw new Error('down');
    });
    await svc.run(now);
    expect(prisma.prescriptionScan.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.prescriptionScan.deleteMany).toHaveBeenCalledWith({ where: { id: 'a' } });
  });

  it('skips scan purge when storage is not configured', async () => {
    const { svc, prisma } = build();
    await svc.run(now);
    expect(prisma.prescriptionScan.findMany).not.toHaveBeenCalled();
  });
});
