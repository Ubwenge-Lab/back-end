import { NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';

describe('NotificationsService.remove ownership', () => {
  let rows: Array<{ id: string; userId: string }>;
  let prisma: any;
  let svc: NotificationsService;

  beforeEach(() => {
    rows = [{ id: 'n1', userId: 'u1' }];
    prisma = {
      notification: {
        deleteMany: jest.fn(async ({ where }: any) => {
          const matched = rows.filter(
            (x) => x.id === where.id && x.userId === where.userId,
          );
          rows = rows.filter((x) => !matched.includes(x));
          return { count: matched.length };
        }),
      },
    };
    svc = new NotificationsService(prisma, {} as any, {} as any);
  });

  it("refuses to delete another user's notification", async () => {
    await expect(svc.remove('n1', 'attacker')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(rows).toHaveLength(1);
  });

  it('deletes the owner notification', async () => {
    await expect(svc.remove('n1', 'u1')).resolves.toEqual({ deleted: true });
    expect(rows).toHaveLength(0);
    expect(prisma.notification.deleteMany).toHaveBeenCalledWith({
      where: { id: 'n1', userId: 'u1' },
    });
  });

  it('reports a missing notification as not found', async () => {
    await expect(svc.remove('nope', 'u1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
