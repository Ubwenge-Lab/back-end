import { NotificationsService } from './notifications.service';

describe('NotificationsService.findByUser paging', () => {
  const rows = Array.from({ length: 130 }, (_, i) => ({
    id: `n${String(i).padStart(3, '0')}`,
    userId: 'u1',
  }));
  const prisma: any = {
    notification: {
      findMany: jest.fn(async (args: any) => {
        let r = rows.filter((x) => x.userId === args.where.userId);
        if (args.cursor) {
          const at = r.findIndex((x) => x.id === args.cursor.id);
          r = at < 0 ? [] : r.slice(at + (args.skip ?? 0));
        }
        return r.slice(0, args.take);
      }),
      count: jest.fn(async () => rows.length),
    },
  };
  const svc = new NotificationsService(prisma, {} as any, {} as any);

  it('caps the default response at 100, scoped to the caller, newest first', async () => {
    const page = await svc.findByUser('u1');
    expect(page.items).toHaveLength(100);
    expect(page.total).toBe(130);
    expect(page.nextCursor).toBe('n099');
    const args = prisma.notification.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ userId: 'u1' });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('second page returns the rest with no further cursor', async () => {
    const page = await svc.findByUser('u1', undefined, {
      take: 100,
      cursor: 'n099',
    });
    expect(page.items).toHaveLength(30);
    expect(page.nextCursor).toBeNull();
  });
});

describe('NotificationsService.unreadCount', () => {
  it('counts only the caller unread rows and returns just a number', async () => {
    const prisma: any = { notification: { count: jest.fn(async () => 4) } };
    const svc = new NotificationsService(prisma, {} as any, {} as any);
    await expect(svc.unreadCount('u1')).resolves.toEqual({ unread: 4 });
    expect(prisma.notification.count).toHaveBeenCalledWith({
      where: { userId: 'u1', isRead: false },
    });
  });
});
