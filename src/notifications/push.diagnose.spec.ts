import { NotFoundException } from '@nestjs/common';
import { fakeServiceAccountJson } from './push.test-util';

const sendEachForMulticast = jest.fn();
const initializeApp = jest.fn((..._a: any[]) => ({ name: 'evuze-push' }));
jest.mock('firebase-admin/app', () => ({
  initializeApp: (...a: any[]) => (initializeApp as any)(...a),
  cert: (x: any) => x,
  getApps: () => [],
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: () => ({ sendEachForMulticast }),
}));

import { PushService } from './push.service';
import {
  buildHint,
  hintForCode,
  pushRuntimeState,
  sanitizeFcmCode,
} from './push-diagnosis';

// Tokens are built at runtime so no secret-like literal sits in the repo.
const TOKEN_A = 'tokA' + 'x'.repeat(40);
const TOKEN_B = 'tokB' + 'y'.repeat(40);

function dev(token: string, over: any = {}) {
  return {
    token,
    locale: null,
    platform: 'android',
    revokedAt: null,
    createdAt: new Date('2026-12-01T08:00:00Z'),
    lastSeenAt: new Date('2026-12-20T08:00:00Z'),
    ...over,
  };
}

function build(
  opts: {
    devices?: any[];
    prefs?: any;
    user?: object | null;
    locale?: string;
  } = {},
) {
  const prisma: any = {
    user: {
      findUnique: jest.fn(async () =>
        opts.user === null
          ? null
          : (opts.user ?? { id: 'u1', locale: opts.locale ?? null }),
      ),
    },
    notificationPref: { findUnique: jest.fn(async () => opts.prefs ?? null) },
    deviceToken: {
      findMany: jest.fn(async () => opts.devices ?? [dev(TOKEN_A)]),
      updateMany: jest.fn(),
    },
  };
  return { svc: new PushService(prisma), prisma };
}

describe('PushService.diagnose', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  });
  afterAll(() => {
    process.env = saved;
  });
  const noToken = (o: unknown) => {
    const j = JSON.stringify(o);
    expect(j).not.toContain(TOKEN_A);
    expect(j).not.toContain(TOKEN_B);
    expect(j).not.toContain('PRIVATE KEY');
  };

  it('404 for an unknown e-mail', async () => {
    const { svc } = build({ user: null });
    await expect(svc.diagnose('x@example.com')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('unconfigured: skipped, nothing sent, hint says to set the variable', async () => {
    const { svc } = build();
    const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
    expect(d.configured).toBe(false);
    expect(d.firebaseInit).toBe('skipped');
    expect(d.send).toMatchObject({
      attempted: false,
      skippedBecause: 'unconfigured',
      sent: 0,
    });
    expect(d.hint).toMatch(/not configured/i);
    expect(sendEachForMulticast).not.toHaveBeenCalled();
  });

  it('misconfigured variable is reported', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = 'nope';
    const { svc } = build();
    const { diagnosis: d } = await svc.diagnose('a@b.co');
    expect(d).toMatchObject({ configured: false, misconfigured: true });
    expect(d.hint).toMatch(/not a valid service-account/i);
  });

  it('init failure: init-failed with its code and project id', async () => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    initializeApp.mockImplementationOnce(() => {
      throw Object.assign(new Error('bad PRIVATE KEY text'), {
        code: 'app/invalid-credential',
      });
    });
    const { svc } = build();
    const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
    expect(d.firebaseInit).toBe('failed');
    expect(d.send.skippedBecause).toBe('init-failed');
    expect(d.firebaseProjectId).toMatch(/^p-/);
    expect(d.hint).toMatch(/app\/invalid-credential/);
    expect(pushRuntimeState.firebaseInit).toBe('failed');
    noToken(d);
  });

  describe('configured', () => {
    beforeEach(() => {
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fakeServiceAccountJson();
    });

    it('no-devices (revoked ones counted)', async () => {
      const { svc } = build({
        devices: [dev(TOKEN_A, { revokedAt: new Date() })],
      });
      const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
      expect(d.devices).toMatchObject({ active: 0, revoked: 1 });
      expect(d.send.skippedBecause).toBe('no-devices');
      expect(d.hint).toMatch(/revoked/);
      noToken(d);
    });

    it('prefs off', async () => {
      const { svc } = build({
        prefs: {
          pushEnabled: false,
          appointmentReminders: true,
          medicationReminders: true,
          quietStartMin: null,
          quietEndMin: null,
        },
      });
      const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
      expect(d.send.skippedBecause).toBe('prefs');
      expect(d.prefs.pushEnabled).toBe(false);
      expect(sendEachForMulticast).not.toHaveBeenCalled();
    });

    it('quiet hours', async () => {
      const { svc } = build({
        prefs: {
          pushEnabled: true,
          appointmentReminders: true,
          medicationReminders: true,
          quietStartMin: 0,
          quietEndMin: 23 * 60 + 59,
        },
      });
      const noon = new Date('2026-12-20T10:00:00Z');
      const { diagnosis: d } = await svc.diagnose(
        'a@b.co',
        { send: true },
        noon,
      );
      expect(d.prefs.quietHoursActiveNow).toBe(true);
      expect(d.send.skippedBecause).toBe('quiet-hours');
    });

    it('diagnosis only by default: nothing sent, no revoke', async () => {
      const { svc, prisma } = build();
      const { diagnosis: d } = await svc.diagnose('a@b.co');
      expect(d.send).toMatchObject({ attempted: false, sent: 0, failed: 0 });
      expect(d.devices).toMatchObject({
        active: 1,
        platforms: ['android'],
        lastRegisteredAt: '2026-12-01T08:00:00.000Z',
        lastSeen: '2026-12-20T08:00:00.000Z',
      });
      expect(d.firebaseInit).toBe('ok');
      expect(sendEachForMulticast).not.toHaveBeenCalled();
      expect(prisma.deviceToken.updateMany).not.toHaveBeenCalled();
      expect(d.hint).toMatch(/"send": true/);
    });

    it('send: true sends one generic localised push and reports success', async () => {
      sendEachForMulticast.mockResolvedValue({
        responses: [{ success: true }],
      });
      const { svc } = build({ locale: 'fr' });
      const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
      expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
      const msg = sendEachForMulticast.mock.calls[0][0];
      expect(msg.notification.title).toBe('Notification de test E-Vuze');
      expect(msg.tokens).toEqual([TOKEN_A]);
      expect(d.send).toMatchObject({ attempted: true, sent: 1, failed: 0 });
      noToken(d);
    });

    it.each([
      ['messaging/registration-token-not-registered', /no longer valid/],
      ['messaging/invalid-argument', /invalid/],
      ['messaging/mismatched-credential', /e-vuze-5521a/],
      ['messaging/third-party-auth-error', /APNs|Cloud Messaging/],
      ['messaging/internal-error', /temporary/],
      ['app/invalid-credential', /service account/],
    ])(
      'FCM error %s maps to a hint, token never leaks, no revoke',
      async (code, re) => {
        sendEachForMulticast.mockResolvedValue({
          responses: [
            {
              success: false,
              error: { code, message: `bad token ${TOKEN_A} here` },
            },
          ],
        });
        const { svc, prisma } = build();
        const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
        expect(d.send).toMatchObject({
          sent: 0,
          failed: 1,
          errorCodes: [code],
        });
        expect(d.hint).toMatch(re);
        expect(prisma.deviceToken.updateMany).not.toHaveBeenCalled();
        noToken(d);
      },
    );

    it('an unknown/odd error code (or a throw carrying a token) is not echoed', async () => {
      sendEachForMulticast.mockRejectedValue(
        Object.assign(new Error(TOKEN_B), { code: `weird ${TOKEN_B}` }),
      );
      const { svc } = build({ devices: [dev(TOKEN_A), dev(TOKEN_B)] });
      const { diagnosis: d } = await svc.diagnose('a@b.co', { send: true });
      expect(d.send.errorCodes).toEqual(['unknown-error']);
      expect(d.send.failed).toBe(2);
      noToken(d);
    });
  });
});

describe('push-diagnosis helpers', () => {
  it('sanitizeFcmCode only passes well-formed codes', () => {
    expect(sanitizeFcmCode('messaging/internal-error')).toBe(
      'messaging/internal-error',
    );
    expect(sanitizeFcmCode('hello world')).toBe('unknown-error');
    expect(sanitizeFcmCode(undefined)).toBe('unknown-error');
  });
  it('unknown codes still get a generic hint', () => {
    expect(hintForCode('messaging/brand-new')).toMatch(/unexpected/);
  });
  it('buildHint reports a delivered test', () => {
    expect(
      buildHint({
        configured: true,
        misconfigured: false,
        firebaseInit: 'ok',
        activeDevices: 1,
        revokedDevices: 0,
        attempted: true,
        sent: 1,
        failed: 0,
        errorCodes: [],
        sendRequested: true,
      }),
    ).toMatch(/accepted the test push/);
  });
});
