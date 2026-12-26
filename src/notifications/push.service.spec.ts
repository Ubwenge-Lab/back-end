import { Logger } from '@nestjs/common';
import { fakeServiceAccountJson } from './push.test-util';

const sendEachForMulticast = jest.fn();
const initializeApp = jest.fn(() => ({ name: 'evuze-push' }));
const imports = jest.fn();
jest.mock('firebase-admin/app', () => {
  imports('app');
  return {
    initializeApp: (...a: any[]) => (initializeApp as any)(...a),
    cert: (x: any) => x,
    getApps: () => [],
  };
});
jest.mock('firebase-admin/messaging', () => {
  imports('messaging');
  return { getMessaging: () => ({ sendEachForMulticast }) };
});

import { PushService, PUSH_BATCH_SIZE } from './push.service';

function build(
  opts: { prefs?: any; locale?: string | null; tokens?: any[] } = {},
) {
  const tokens = opts.tokens ?? [
    { token: 'tok-a-' + 'x'.repeat(30), locale: null },
  ];
  const prisma: any = {
    notificationPref: { findUnique: jest.fn(async () => opts.prefs ?? null) },
    user: {
      findUnique: jest.fn(async () => ({ locale: opts.locale ?? null })),
    },
    deviceToken: {
      findMany: jest.fn(async () => tokens),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  const svc = new PushService(prisma);
  svc.retryDelayMs = 0;
  return { svc, prisma, tokens };
}
const ok = (n: number) => ({
  responses: Array.from({ length: n }, () => ({ success: true })),
});

describe('PushService', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  });
  afterAll(() => {
    process.env = saved;
  });

  it('is inert without credentials: no SDK, no DB, one debug line, no warn', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { svc, prisma } = build();
    for (let i = 0; i < 3; i++) {
      expect(
        await svc.notifyUser('u1', {
          type: 'PRESCRIPTION_READY',
          notificationId: 'n1',
        }),
      ).toEqual({ sent: 0, skipped: 'unconfigured' });
    }
    expect(imports).not.toHaveBeenCalled();
    expect(prisma.deviceToken.findMany).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends localized data+notification messages (account language wins)', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    sendEachForMulticast.mockResolvedValue(ok(1));
    const { svc } = build({ locale: 'fr-RW' });
    const r = await svc.notifyUser('u1', {
      type: 'PRESCRIPTION_READY',
      notificationId: 'n1',
      prescriptionId: 'rx1',
    });
    expect(r.sent).toBe(1);
    const msg = sendEachForMulticast.mock.calls[0][0];
    expect(msg.notification.body).toBe('Votre ordonnance est prête.');
    expect(msg.data).toEqual({
      type: 'PRESCRIPTION_READY',
      notificationId: 'n1',
      prescriptionId: 'rx1',
    });
    expect(initializeApp).toHaveBeenCalledTimes(1);
  });

  it('consent push never carries a code and uses neutral copy', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    sendEachForMulticast.mockResolvedValue(ok(1));
    const { svc } = build();
    await svc.notifyUser('u1', {
      type: 'PATIENT_CONSENT_REQUEST',
      notificationId: 'n2',
    });
    const msg = sendEachForMulticast.mock.calls[0][0];
    expect(msg.notification.body).toBe(
      'A hospital asked to add you as a patient. Open the app.',
    );
    expect(Object.keys(msg.data).sort()).toEqual(['notificationId', 'type']);
  });

  it('does not push types outside the allow-list', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    const { svc } = build();
    for (const t of [
      'NEW_CHAT_MESSAGE',
      'LOW_STOCK',
      'PHARMACY_APPROVED',
      'LAB_RESULT_READY',
    ]) {
      expect(
        (await svc.notifyUser('u1', { type: t, notificationId: 'n' })).skipped,
      ).toBe('type');
    }
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('respects preferences and quiet hours (UTC, wrapping midnight)', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    sendEachForMulticast.mockResolvedValue(ok(1));
    const off = build({ prefs: { pushEnabled: false } });
    expect(
      (
        await off.svc.notifyUser('u', {
          type: 'PRESCRIPTION_READY',
          notificationId: 'n',
        })
      ).skipped,
    ).toBe('prefs');
    const noRem = build({
      prefs: { pushEnabled: true, appointmentReminders: false },
    });
    expect(
      (
        await noRem.svc.notifyUser('u', {
          type: 'APPOINTMENT_REMINDER',
          notificationId: 'n',
        })
      ).skipped,
    ).toBe('prefs');
    const quiet = build({
      prefs: {
        pushEnabled: true,
        appointmentReminders: true,
        quietStartMin: 22 * 60,
        quietEndMin: 7 * 60,
      },
    });
    const p = { type: 'PRESCRIPTION_READY', notificationId: 'n' };
    expect(
      (await quiet.svc.notifyUser('u', p, new Date('2026-12-26T23:30:00Z')))
        .skipped,
    ).toBe('quiet-hours');
    expect(
      (await quiet.svc.notifyUser('u', p, new Date('2026-12-26T03:00:00Z')))
        .skipped,
    ).toBe('quiet-hours');
    expect(
      (await quiet.svc.notifyUser('u', p, new Date('2026-12-26T12:00:00Z')))
        .sent,
    ).toBe(1);
  });

  it('revokes dead tokens, retries transient failures once, never throws', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    const tokens = ['a', 'b', 'c'].map((c) => ({
      token: `${c}-${'z'.repeat(30)}`,
      locale: null,
    }));
    sendEachForMulticast
      .mockResolvedValueOnce({
        responses: [
          { success: true },
          {
            success: false,
            error: { code: 'messaging/registration-token-not-registered' },
          },
          { success: false, error: { code: 'messaging/server-unavailable' } },
        ],
      })
      .mockResolvedValueOnce({ responses: [{ success: true }] });
    const { svc, prisma } = build({ tokens });
    const r = await svc.notifyUser('u1', {
      type: 'ORDER_DELIVERED',
      notificationId: 'n',
    });
    expect(r.sent).toBe(2);
    expect(prisma.deviceToken.updateMany).toHaveBeenCalledWith({
      where: { token: { in: [tokens[1].token] } },
      data: { revokedAt: expect.any(Date) },
    });
    expect(sendEachForMulticast).toHaveBeenCalledTimes(2);
    expect(sendEachForMulticast.mock.calls[1][0].tokens).toEqual([
      tokens[2].token,
    ]);

    sendEachForMulticast.mockRejectedValue(new Error('boom'));
    expect(
      (
        await svc.notifyUser('u1', {
          type: 'ORDER_DELIVERED',
          notificationId: 'n',
        })
      ).skipped,
    ).toBe('error');
  });

  it('batches at most 500 tokens per multicast and never logs tokens', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const tokens = Array.from({ length: PUSH_BATCH_SIZE + 5 }, (_, i) => ({
      token: `t${i}-${'q'.repeat(30)}`,
      locale: null,
    }));
    sendEachForMulticast.mockImplementation(async (m: any) =>
      ok(m.tokens.length),
    );
    const { svc } = build({ tokens });
    const r = await svc.notifyUser('u1', {
      type: 'ORDER_DELIVERED',
      notificationId: 'n',
    });
    expect(r.sent).toBe(PUSH_BATCH_SIZE + 5);
    expect(
      sendEachForMulticast.mock.calls.map((c) => c[0].tokens.length),
    ).toEqual([PUSH_BATCH_SIZE, 5]);
    sendEachForMulticast.mockRejectedValue(new Error(tokens[0].token));
    await svc.notifyUser('u1', {
      type: 'ORDER_DELIVERED',
      notificationId: 'n',
    });
    for (const c of warn.mock.calls)
      expect(String(c[0])).not.toContain('q'.repeat(30));
  });
});
