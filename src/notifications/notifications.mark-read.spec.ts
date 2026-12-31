import { NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';

describe('NotificationsService.markAsRead ownership', () => {
  const rows = [{ id: 'n1', userId: 'u1', isRead: false }];
  const prisma: any = {
    notification: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const r = rows.filter((x) => x.id === where.id && x.userId === where.userId);
        r.forEach((x) => Object.assign(x, data));
        return { count: r.length };
      }),
      findUnique: jest.fn(async ({ where }: any) => rows.find((x) => x.id === where.id)),
    },
  };
  const svc = new NotificationsService(prisma, {} as any, {} as any);

  it("rejects marking another user's notification", async () => {
    await expect(svc.markAsRead('n1', 'attacker')).rejects.toBeInstanceOf(NotFoundException);
    expect(rows[0].isRead).toBe(false);
  });

  it('marks own notification as read', async () => {
    await svc.markAsRead('n1', 'u1');
    expect(rows[0].isRead).toBe(true);
  });
});
