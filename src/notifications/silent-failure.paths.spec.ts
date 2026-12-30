// Hot paths that used to swallow failures silently now report exactly once (and still swallow).
const report = jest.fn();
jest.mock('../observability/silent-failure', () => ({
  ...jest.requireActual('../observability/silent-failure'),
  reportSilentFailure: (...a: unknown[]) => report(...a),
}));
const sendEachForMulticast = jest.fn();
jest.mock('firebase-admin/app', () => ({
  initializeApp: () => ({ name: 'evuze-push' }),
  cert: (x: any) => x,
  getApps: () => [],
}));
jest.mock('firebase-admin/messaging', () => ({ getMessaging: () => ({ sendEachForMulticast }) }));

import { Logger } from '@nestjs/common';
import { fakeServiceAccountJson } from './push.test-util';
import { PushService } from './push.service';
import { NotificationsService } from './notifications.service';
import { EmailService } from './email.service';
import { TrackJob } from '../system-admin/job-run';
import { AppointmentRemindersService } from '../appointments/appointment-reminders.service';
import { GrowthCleanupService } from '../maintenance/growth-cleanup.service';

const calls = (area: string) => report.mock.calls.filter((c) => c[0] === area);

describe('silent failures are reported once', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    process.env = saved;
  });

  const pushPrisma = (): any => ({
    notificationPref: { findUnique: jest.fn(async () => null) },
    user: { findUnique: jest.fn(async () => ({ locale: null })) },
    deviceToken: {
      findMany: jest.fn(async () => [{ token: 't-' + 'x'.repeat(30), locale: null }]),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  });

  it('push: a rejected send (auth/quota) is reported with its code; a dead token is not', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    const svc = new PushService(pushPrisma());
    svc.retryDelayMs = 0;
    sendEachForMulticast.mockResolvedValueOnce({
      responses: [{ success: false, error: { code: 'messaging/registration-token-not-registered' } }],
    });
    await svc.notifyUser('u1', { type: 'ORDER_DELIVERED', notificationId: 'n' });
    expect(calls('push')).toHaveLength(0);

    sendEachForMulticast.mockResolvedValueOnce({
      responses: [{ success: false, error: { code: 'messaging/third-party-auth-error' } }],
    });
    await svc.notifyUser('u1', { type: 'ORDER_DELIVERED', notificationId: 'n' });
    expect(calls('push')).toHaveLength(1);
    expect(calls('push')[0][1]).toBe('send-rejected');
  });

  it('push: a thrown send error is reported once and notifyUser still never throws', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    const svc = new PushService(pushPrisma());
    sendEachForMulticast.mockRejectedValue(new Error('boom for a@b.co'));
    const r = await svc.notifyUser('u1', { type: 'ORDER_DELIVERED', notificationId: 'n' });
    expect(r.skipped).toBe('error');
    expect(calls('push')).toHaveLength(1);
    expect(JSON.stringify(report.mock.calls)).not.toContain('a@b.co');
  });

  it('push: a missing or invalid service account is reported (production would otherwise never notice)', async () => {
    const svc = new PushService(pushPrisma());
    await svc.notifyUser('u1', { type: 'ORDER_DELIVERED', notificationId: 'n' });
    expect(calls('push').map((c) => c[1])).toEqual(['unconfigured']);
  });

  it('notifications: create failure and a failing push hook are each reported once, create still returns null', async () => {
    const prisma: any = { notification: { create: jest.fn(async () => { throw new Error('db down'); }) } };
    const svc = new NotificationsService(prisma, { sendNotificationToUser: jest.fn() } as any, {} as any);
    jest.spyOn(svc as any, 'resolveRecipients').mockResolvedValue(['u1']);
    expect(await svc.create({ userId: 'u1', type: 'X', title: 't', message: 'm' } as any)).toBeNull();
    expect(calls('notification')).toHaveLength(1);

    prisma.notification.create = jest.fn(async () => ({ id: 'n1' }));
    const push: any = { notifyUser: jest.fn(async () => { throw new Error('push boom'); }) };
    const svc2 = new NotificationsService(prisma, { sendNotificationToUser: jest.fn() } as any, {} as any, push);
    jest.spyOn(svc2 as any, 'resolveRecipients').mockResolvedValue(['u1']);
    await svc2.create({ userId: 'u1', type: 'X', title: 't', message: 'm' } as any);
    await new Promise((r) => setImmediate(r));
    expect(calls('push').map((c) => c[1])).toEqual(['dispatch']);
  });

  it('email: a failed send is reported once and the caller still gets no error (non-production)', async () => {
    const svc = new EmailService({ get: (k: string) => (k === 'NODE_ENV' ? 'test' : undefined) } as any);
    (svc as any).resend = { emails: { send: jest.fn(async () => { throw new Error('resend 500 to a@b.co'); }) } };
    await expect(svc.sendCustomEmail('a@b.co', 's', 'm')).resolves.toBeUndefined();
    expect(calls('email')).toHaveLength(1);
    expect(calls('email')[0][1]).toBe('sendCustomEmail');
    expect(JSON.stringify(report.mock.calls)).not.toContain('a@b.co');
  });

  it('jobs: a failed tracked run is reported once per run and still rethrows', async () => {
    class J {
      @TrackJob('demo-job')
      async run() {
        throw new Error('nope');
      }
    }
    await expect(new J().run()).rejects.toThrow('nope');
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0].slice(0, 2)).toEqual(['job', 'demo-job']);
  });

  it('jobs: growth cleanup reports once per run with the number of failed steps', async () => {
    const boom = jest.fn(async () => { throw new Error('db'); });
    const prisma: any = {
      orderIdempotencyKey: { deleteMany: boom },
      appointmentIdempotencyKey: { deleteMany: boom },
      scanIdempotencyKey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      authSession: { deleteMany: jest.fn(async () => ({ count: 0 })) },
    };
    const svc = new GrowthCleanupService(prisma, { isConfigured: () => false } as any);
    await svc.run();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][1]).toBe('growth-table-cleanup');
    expect(report.mock.calls[0][3]).toEqual({ count: 2 });
  });

  it('reminders: failed creations are one report per run with the count, not one per appointment', async () => {
    const NOW = new Date('2026-12-26T08:00:00Z');
    const mk = (id: string) => ({
      id, status: 'SCHEDULED', date: new Date(NOW.getTime() + 24 * 3600_000 + 2 * 3600_000),
      createdAt: new Date(NOW.getTime() - 48 * 3600_000), type: 'IN_PERSON',
      patient: { userId: `pat-${id}` }, doctor: { userId: `doc-${id}` },
    });
    const prisma: any = {
      appointment: { findMany: jest.fn(async () => [mk('a'), mk('b')]) },
      user: { findMany: jest.fn(async ({ where }: any) => where.id.in.map((id: string) => ({ id, locale: null }))) },
      notificationPref: { findMany: jest.fn(async () => []) },
      reminderLog: {
        createMany: jest.fn(async () => ({ count: 1 })),
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const svc = new AppointmentRemindersService(prisma, { create: jest.fn(async () => null) } as any);
    await svc.run(NOW);
    const r = calls('reminder').filter((c) => c[1] === 'create-failed');
    expect(r.length).toBeGreaterThanOrEqual(1);
    expect(r.every((c) => c[3].count >= 1)).toBe(true);
  });
});

describe('payment provider failures', () => {
  it('reports outages and bad keys, not ordinary provider 4xx answers', async () => {
    jest.clearAllMocks();
    const { FlutterwaveService } = await import('../payments/flutterwave.service');
    const http: any = { post: jest.fn(), get: jest.fn() };
    const cfg: any = { get: () => 'x' };
    const svc: any = new FlutterwaveService(cfg, http);
    const rx = await import('rxjs');
    http.post.mockReturnValue(rx.throwError(() => Object.assign(new Error('declined'), { response: { status: 400, data: { message: 'declined' } } })));
    await expect(svc.initializePayment({ orderId: 'o', txRef: 't', amount: 1, customerEmail: 'a@b.co', customerName: 'n', customerPhone: '1', paymentMethod: 'CARD' })).rejects.toBeDefined();
    expect(report).not.toHaveBeenCalled();
    http.post.mockReturnValue(rx.throwError(() => Object.assign(new Error('bad gateway'), { response: { status: 502 } })));
    await expect(svc.initializePayment({ orderId: 'o', txRef: 't', amount: 1, customerEmail: 'a@b.co', customerName: 'n', customerPhone: '1', paymentMethod: 'CARD' })).rejects.toBeDefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0].slice(0, 3)).toEqual(['payment', 'provider-init', 'HTTP502']);
  });
});
