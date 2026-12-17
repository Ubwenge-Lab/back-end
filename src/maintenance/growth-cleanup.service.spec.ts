import { GrowthCleanupService, IDEMPOTENCY_KEY_TTL_MS } from './growth-cleanup.service';

const build = () => {
  const prisma: any = {
    orderIdempotencyKey: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
    authSession: { deleteMany: jest.fn().mockResolvedValue({ count: 5 }) },
  };
  return { svc: new GrowthCleanupService(prisma), prisma };
};

describe('GrowthCleanupService', () => {
  const now = new Date('2026-12-17T12:00:00Z');

  it('deletes idempotency keys older than 24h and sessions expired before now', async () => {
    const { svc, prisma } = build();
    const res = await svc.run(now);
    expect(res).toEqual({ idempotencyKeys: 3, expiredSessions: 5 });
    expect(prisma.orderIdempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS) } },
    });
    expect(prisma.authSession.deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: now } },
    });
  });

  it('one failing step does not stop the other and does not throw', async () => {
    const { svc, prisma } = build();
    prisma.orderIdempotencyKey.deleteMany.mockRejectedValue(new Error('boom secret'));
    const res = await svc.run(now);
    expect(res).toEqual({ idempotencyKeys: 0, expiredSessions: 5 });
    expect(prisma.authSession.deleteMany).toHaveBeenCalled();
  });

  it('logs counts only', async () => {
    const { svc } = build();
    const spy = jest.spyOn((svc as any).logger, 'log').mockImplementation();
    await svc.run(now);
    expect(spy).toHaveBeenCalledWith(
      'growth cleanup: deleted 3 idempotency keys, 5 expired sessions',
    );
  });
});
