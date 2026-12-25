import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  isPushConfigured,
  isPushMisconfigured,
  loadServiceAccount,
} from './push-config';
import { buildPushMessage, PUSH_TYPES, PushCopyParams } from './push-copy';
import { DEFAULT_PREFS, inQuietHours } from './notification-prefs.service';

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

/**
 * FCM sender. Inert without FIREBASE_SERVICE_ACCOUNT_JSON/_B64: no SDK import, no DB access,
 * one debug line, never throws, callers never await it on the request path. Tokens and the
 * service account are never logged.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private messagingPromise: Promise<MessagingLike | null> | null = null;
  private loggedDisabled = false;
  /** Pause before the single retry of transient failures (tests set 0). */
  retryDelayMs = 1000;

  constructor(private readonly prisma: PrismaService) {}

  isConfigured(): boolean {
    return isPushConfigured();
  }

  private getMessaging(): Promise<MessagingLike | null> {
    if (this.messagingPromise === null) {
      this.messagingPromise = (async () => {
        const sa = loadServiceAccount();
        if (!sa) return null;
        try {
          const { initializeApp, cert, getApps } =
            await import('firebase-admin/app');
          const { getMessaging } = await import('firebase-admin/messaging');
          const name = 'evuze-push';
          const app =
            getApps().find((a) => a.name === name) ??
            initializeApp({ credential: cert(sa as any) }, name);
          return getMessaging(app) as unknown as MessagingLike;
        } catch (e) {
          this.logger.warn(
            `Push disabled: Firebase failed to initialise (${(e as Error).name})`,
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
        if (!this.loggedDisabled) {
          this.loggedDisabled = true;
          if (isPushMisconfigured()) {
            this.logger.warn(
              'Push disabled: the Firebase service account variable is set but not valid',
            );
          } else {
            this.logger.debug(
              'Push disabled: no Firebase service account configured',
            );
          }
        }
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
        return { sent: 0, skipped: 'prefs' };
      }
      if (inQuietHours(prefs, now)) return { sent: 0, skipped: 'quiet-hours' };
      if (devices.length === 0) return { sent: 0, skipped: 'no-devices' };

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
      this.logger.warn(`Push failed: ${(e as Error).name}`);
      return { sent: 0, skipped: 'error' };
    }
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
      if (code && DEAD_TOKEN_CODES.has(code)) dead.push(tokens[i]);
      else if (code && TRANSIENT_CODES.has(code)) retry.push(tokens[i]);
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
