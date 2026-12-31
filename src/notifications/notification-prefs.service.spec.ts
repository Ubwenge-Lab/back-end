import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  inQuietHours,
  NotificationPrefsService,
} from './notification-prefs.service';
import { UpdateNotificationPrefsDto } from './dto/notification-prefs.dto';

function build() {
  const rows = new Map<string, any>();
  const prisma: any = {
    notificationPref: {
      findUnique: jest.fn(
        async ({ where }: any) => rows.get(where.userId) ?? null,
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const r = {
          pushEnabled: true,
          appointmentReminders: true,
          medicationReminders: true,
          quietStartMin: null,
          quietEndMin: null,
          ...(rows.get(where.userId) ?? create),
          ...update,
        };
        rows.set(where.userId, r);
        return r;
      }),
    },
  };
  return { svc: new NotificationPrefsService(prisma), prisma };
}

describe('NotificationPrefsService', () => {
  it('returns defaults and applies partial updates scoped to the caller', async () => {
    const { svc, prisma } = build();
    expect(await svc.get('u1')).toEqual({
      pushEnabled: true,
      appointmentReminders: true,
      medicationReminders: true,
      quietHours: null,
    });
    const out = await svc.update('u1', {
      pushEnabled: false,
      quietHours: { start: '22:00', end: '07:30' },
    });
    expect(out).toEqual({
      pushEnabled: false,
      appointmentReminders: true,
      medicationReminders: true,
      quietHours: { start: '22:00', end: '07:30' },
    });
    expect(prisma.notificationPref.upsert.mock.calls[0][0].where).toEqual({
      userId: 'u1',
    });
    expect(
      (await svc.update('u1', { quietHours: null })).quietHours,
    ).toBeNull();
    expect((await svc.get('u2')).pushEnabled).toBe(true);
  });
  it('rejects an empty window', async () => {
    const { svc } = build();
    await expect(
      svc.update('u1', { quietHours: { start: '08:00', end: '08:00' } }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('quiet hours math', () => {
    const p: any = { quietStartMin: 600, quietEndMin: 660 };
    // 10:00-11:00 is Kigali time (UTC+2): 08:30Z is 10:30 in Kigali
    expect(inQuietHours(p, new Date('2026-01-01T08:30:00Z'))).toBe(true);
    expect(inQuietHours(p, new Date('2026-01-01T09:00:00Z'))).toBe(false);
    expect(inQuietHours(p, new Date('2026-01-01T10:30:00Z'))).toBe(false);
  });
  it('dto validation', async () => {
    const v = (o: any) =>
      validate(plainToInstance(UpdateNotificationPrefsDto, o));
    expect(await v({ quietHours: null, pushEnabled: true })).toHaveLength(0);
    expect(
      await v({ quietHours: { start: '25:00', end: '07:00' } }),
    ).not.toHaveLength(0);
    expect(await v({ pushEnabled: 'yes' })).not.toHaveLength(0);
  });
});
