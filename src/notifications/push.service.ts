import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  isPushConfigured,
  isPushMisconfigured,
  loadServiceAccount,
} from './push-config';
import {
  buildPushMessage,
  buildTestPushMessage,
  PUSH_TYPES,
  PushCopyParams,
} from './push-copy';
import {
  buildHint,
  DiagnosisFacts,
  FirebaseInitState,
  pushRuntimeState,
  sanitizeFcmCode,
  setFirebaseInitState,
} from './push-diagnosis';
import { DEFAULT_PREFS, inQuietHours } from './notification-prefs.service';
import { reportSilentFailure } from '../observability/silent-failure';

/** FCM allows 500 tokens per multicast. */
export const PUSH_BATCH_SIZE = 500;

const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);
const TRANSIENT_CODES = new Set([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/unavailable',
]);

/** The slice of firebase-admin Messaging this service uses. */
interface MessagingLike {
  sendEachForMulticast(m: unknown): Promise<{
    responses: { success: boolean; error?: { code?: string } }[];
  }>;
}

export interface PushPayload {
  type: string;
  notificationId: string;
  appointmentId?: string | null;
  orderId?: string | null;
  prescriptionId?: string | null;
  params?: PushCopyParams;
}

export interface PushResult {
  sent: number;
  skipped?:
    | 'unconfigured'
    | 'type'
    | 'prefs'
    | 'quiet-hours'
    | 'no-devices'
    | 'error';
}

/** What POST /system-admin/push/test returns. Never contains a token or a credential. */
export interface PushDiagnosis {
  configured: boolean;
  misconfigured: boolean;
  firebaseInit: FirebaseInitState;
  firebaseProjectId?: string;
  devices: {
    active: number;
    revoked: number;
    platforms?: string[];
    lastRegisteredAt?: string;
    lastSeen?: string;
  };
  prefs: {
    pushEnabled: boolean;
    appointmentReminders: boolean;
    medicationReminders: boolean;
    quietHoursActiveNow: boolean;
  };
  send: {
    attempted: boolean;
    skippedBecause?:
      | 'unconfigured'
      | 'no-devices'
      | 'prefs'
      | 'quiet-hours'
      | 'init-failed';
    sent: number;
    failed: number;
    errorCodes: string[];
  };
  hint: string;
}

/**
 * FCM sender. Inert without FIREBASE_SERVICE_ACCOUNT_JSON/_B64: no SDK import, no DB access,
 * one warning per process, never throws, callers never await it on the request path. Tokens and the
 * service account are never logged.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private messagingPromise: Promise<MessagingLike | null> | null = null;
  private readonly warned = new Set<string>();
  /** Pause before the single retry of transient failures (tests set 0). */
  retryDelayMs = 1000;

  constructor(private readonly prisma: PrismaService) {}

  isConfigured(): boolean {
    return isPushConfigured();
  }

  /** One warning per process per key, so Render logs show the cause without a line per message. */
  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger.warn(message);
  }

  private getMessaging(): Promise<MessagingLike | null> {
    if (this.messagingPromise === null) {
      this.messagingPromise = (async () => {
        const sa = loadServiceAccount();
        if (!sa) {
          setFirebaseInitState('skipped');
          return null;
        }
        try {
          const { initializeApp, cert, getApps } =
            await import('firebase-admin/app');
          const { getMessaging } = await import('firebase-admin/messaging');
          const name = 'evuze-push';
          const app =
            getApps().find((a) => a.name === name) ??
            initializeApp({ credential: cert(sa as any) }, name);
          const m = getMessaging(app) as unknown as MessagingLike;
          setFirebaseInitState('ok');
          return m;
        } catch (e) {
          const code = sanitizeFcmCode((e as { code?: unknown }).code);
          setFirebaseInitState('failed', code);
          reportSilentFailure('push', 'init', code);
          this.warnOnce(
            'init-failed',
            `Push disabled: Firebase failed to initialise (${(e as Error).name}, ${code})`,
          );
          return null;
        }
      })();
    }
    return this.messagingPromise;
  }

  /** Never throws. Returns what happened (for tests and the reminder job). */
  async notifyUser(
    userId: string,
    payload: PushPayload,
    now: Date = new Date(),
  ): Promise<PushResult> {
    try {
      if (!this.isConfigured()) {
        reportSilentFailure(
          'push',
          isPushMisconfigured() ? 'misconfigured' : 'unconfigured',
          'NotConfigured',
        );
        this.warnOnce(
          'unconfigured',
          isPushMisconfigured()
            ? 'Push disabled: the Firebase service account variable is set but not valid'
            : 'Push disabled: no Firebase service account configured (set FIREBASE_SERVICE_ACCOUNT_JSON or _B64)',
        );
        return { sent: 0, skipped: 'unconfigured' };
      }
      if (!PUSH_TYPES.has(payload.type)) return { sent: 0, skipped: 'type' };

      const [prefsRow, user, devices] = await Promise.all([
        this.prisma.notificationPref.findUnique({ where: { userId } }),
        this.prisma.user.findUnique({
          where: { id: userId },
          select: { locale: true },
        }),
        this.prisma.deviceToken.findMany({
          where: { userId, revokedAt: null },
          select: { token: true, locale: true },
        }),
      ]);
      const prefs = prefsRow ?? DEFAULT_PREFS;
      if (
        !prefs.pushEnabled ||
        (payload.type === 'APPOINTMENT_REMINDER' && !prefs.appointmentReminders)
      ) {
        this.warnOnce(
          'prefs',
          'Push skipped: the recipient has push (or this reminder type) switched off (logged once per process)',
        );
        return { sent: 0, skipped: 'prefs' };
      }
      if (inQuietHours(prefs, now)) {
        this.warnOnce(
          'quiet-hours',
          'Push skipped: recipient is in quiet hours (logged once per process)',
        );
        return { sent: 0, skipped: 'quiet-hours' };
      }
      if (devices.length === 0) {
        this.warnOnce(
          'no-devices',
          'Push skipped: recipient has no registered device (logged once per process)',
        );
        return { sent: 0, skipped: 'no-devices' };
      }

      const messaging = await this.getMessaging();
      if (!messaging) return { sent: 0, skipped: 'unconfigured' };

      // Group by language: the account language wins, else the device's.
      const byLocale = new Map<string, string[]>();
      for (const d of devices) {
        const loc = user?.locale || d.locale || 'en';
        const key = (loc || 'en').toLowerCase().slice(0, 2);
        byLocale.set(key, [...(byLocale.get(key) ?? []), d.token]);
      }

      const data: Record<string, string> = {
        type: payload.type,
        notificationId: payload.notificationId,
      };
      if (payload.appointmentId) data.appointmentId = payload.appointmentId;
      if (payload.orderId) data.orderId = payload.orderId;
      if (payload.prescriptionId) data.prescriptionId = payload.prescriptionId;

      let sent = 0;
      for (const [loc, tokens] of byLocale) {
        const copy = buildPushMessage(payload.type, loc, payload.params);
        if (!copy) continue;
        for (let i = 0; i < tokens.length; i += PUSH_BATCH_SIZE) {
          sent += await this.sendBatch(
            messaging,
            tokens.slice(i, i + PUSH_BATCH_SIZE),
            copy,
            data,
            payload.type === 'APPOINTMENT_REMINDER'
              ? 2 * 3600_000
              : 24 * 3600_000,
          );
        }
      }
      return { sent };
    } catch (e) {
      reportSilentFailure('push', 'send', e);
      this.warnOnce(
        `failed:${(e as Error).name}`,
        `Push failed: ${(e as Error).name} (logged once per process)`,
      );
      return { sent: 0, skipped: 'error' };
    }
  }

  /**
   * SYSTEM_ADMIN diagnosis for one account. Reads state; sends ONE generic test push only when
   * `send` is true. Unlike the real send path it never revokes tokens (a diagnosis has no side
   * effects, and a dead token stays visible on the next run). Never returns tokens or credentials.
   */
  async diagnose(
    email: string,
    opts: { send?: boolean } = {},
    now: Date = new Date(),
  ): Promise<{ userId: string; diagnosis: PushDiagnosis }> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      select: { id: true, locale: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const [prefsRow, devices] = await Promise.all([
      this.prisma.notificationPref.findUnique({ where: { userId: user.id } }),
      this.prisma.deviceToken.findMany({
        where: { userId: user.id },
        select: {
          token: true,
          locale: true,
          platform: true,
          revokedAt: true,
          createdAt: true,
          lastSeenAt: true,
        },
      }),
    ]);
    const prefs = prefsRow ?? DEFAULT_PREFS;
    const active = devices.filter((d) => !d.revokedAt);
    const quiet = inQuietHours(prefs, now);
    const max = (ds: Date[]) =>
      ds.length
        ? new Date(Math.max(...ds.map((d) => d.getTime()))).toISOString()
        : undefined;

    const configured = this.isConfigured();
    const misconfigured = isPushMisconfigured();
    const sa = configured ? loadServiceAccount() : null;
    let messaging: MessagingLike | null = null;
    let firebaseInit: FirebaseInitState = 'skipped';
    if (configured) {
      messaging = await this.getMessaging();
      firebaseInit = messaging ? 'ok' : 'failed';
    }

    let skippedBecause: PushDiagnosis['send']['skippedBecause'];
    if (!configured) skippedBecause = 'unconfigured';
    else if (!messaging) skippedBecause = 'init-failed';
    else if (!prefs.pushEnabled) skippedBecause = 'prefs';
    else if (quiet) skippedBecause = 'quiet-hours';
    else if (active.length === 0) skippedBecause = 'no-devices';

    let attempted = false;
    let sent = 0;
    let failed = 0;
    const codes = new Set<string>();
    if (opts.send && !skippedBecause && messaging) {
      attempted = true;
      const byLocale = new Map<string, string[]>();
      for (const d of active) {
        const key = (user.locale || d.locale || 'en').toLowerCase().slice(0, 2);
        byLocale.set(key, [...(byLocale.get(key) ?? []), d.token]);
      }
      for (const [loc, tokens] of byLocale) {
        const copy = buildTestPushMessage(loc);
        try {
          const res = await messaging.sendEachForMulticast({
            tokens,
            notification: { title: copy.title, body: copy.body },
            data: { type: 'PUSH_TEST' },
            android: { priority: 'high', ttl: 10 * 60_000 },
            apns: { headers: { 'apns-priority': '10' } },
          });
          for (const r of res.responses) {
            if (r.success) sent++;
            else {
              failed++;
              codes.add(sanitizeFcmCode(r.error?.code));
            }
          }
        } catch (e) {
          failed += tokens.length;
          codes.add(sanitizeFcmCode((e as { code?: unknown }).code));
        }
      }
    }

    const errorCodes = [...codes];
    const facts: DiagnosisFacts = {
      configured,
      misconfigured,
      firebaseInit,
      initErrorCode: pushRuntimeState.initErrorCode,
      activeDevices: active.length,
      revokedDevices: devices.length - active.length,
      skippedBecause,
      attempted,
      sent,
      failed,
      errorCodes,
      sendRequested: !!opts.send,
    };
    const platforms = [...new Set(active.map((d) => d.platform))].sort();
    return {
      userId: user.id,
      diagnosis: {
        configured,
        misconfigured,
        firebaseInit,
        ...(sa ? { firebaseProjectId: sa.project_id } : {}),
        devices: {
          active: active.length,
          revoked: devices.length - active.length,
          ...(platforms.length ? { platforms } : {}),
          lastRegisteredAt: max(devices.map((d) => d.createdAt)),
          lastSeen: max(active.map((d) => d.lastSeenAt)),
        },
        prefs: {
          pushEnabled: prefs.pushEnabled,
          appointmentReminders: prefs.appointmentReminders,
          medicationReminders: prefs.medicationReminders,
          quietHoursActiveNow: quiet,
        },
        send: {
          attempted,
          ...(skippedBecause ? { skippedBecause } : {}),
          sent,
          failed,
          errorCodes,
        },
        hint: buildHint(facts),
      },
    };
  }

  private async sendBatch(
    messaging: MessagingLike,
    tokens: string[],
    copy: { title: string; body: string },
    data: Record<string, string>,
    ttlMs: number,
    attempt = 0,
  ): Promise<number> {
    const res = await messaging.sendEachForMulticast({
      tokens,
      notification: { title: copy.title, body: copy.body },
      data,
      android: { priority: 'high', ttl: ttlMs },
      apns: { headers: { 'apns-priority': '10' } },
    });
    let ok = 0;
    const dead: string[] = [];
    const retry: string[] = [];
    res.responses.forEach((r, i) => {
      if (r.success) {
        ok++;
        return;
      }
      const code = r.error?.code;
      this.warnOnce(
        `send:${sanitizeFcmCode(code)}`,
        `Push send error: ${sanitizeFcmCode(code)} (logged once per process; run POST /system-admin/push/test for a diagnosis)`,
      );
      if (code && DEAD_TOKEN_CODES.has(code)) dead.push(tokens[i]);
      else if (code && TRANSIENT_CODES.has(code)) retry.push(tokens[i]);
      // A dead token is routine; anything else (auth, quota, sender mismatch) means pushes are failing.
      else reportSilentFailure('push', 'send-rejected', sanitizeFcmCode(code));
    });
    if (dead.length) {
      await this.prisma.deviceToken.updateMany({
        where: { token: { in: dead } },
        data: { revokedAt: new Date() },
      });
    }
    if (retry.length && attempt === 0) {
      if (this.retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.retryDelayMs));
      }
      ok += await this.sendBatch(messaging, retry, copy, data, ttlMs, 1);
    }
    return ok;
  }
}
