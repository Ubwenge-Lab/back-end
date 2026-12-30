// One small helper for failures the code deliberately swallows (a notification, email, reminder,
// upload or job that must not fail the caller) so they are no longer invisible.
//
//   reportSilentFailure('push', 'send', error, { count: 3 })
//
// What it sends: ONE Sentry message event with a fixed text, tags `area` and `operation`, and the
// fingerprint [area, operation, error name/code]. It never sends the raw error message, stack,
// user data, tokens, emails, phone numbers, request bodies, room names or URLs. Only a short,
// allow-listed error code (e.g. an FCM or Prisma code) and an optional numeric count go along.
//
// Noise control (reuses the existing Sentry setup, does not fight it): each distinct fingerprint
// is reported at most once per DEDUPE_WINDOW_MS per process, and at most MAX_PER_HOUR events in
// total per process. Without a Sentry client (no SENTRY_DSN) it is a no-op. It never throws.

import * as Sentry from '@sentry/nestjs';
import { isExpectedClientError } from './sentry-scrub';

export const DEDUPE_WINDOW_MS = 15 * 60_000;
export const MAX_PER_HOUR = 30;
const MAX_FINGERPRINTS = 200;
const HOUR_MS = 60 * 60_000;

/** Stable, human-readable names: the owner builds Sentry alert rules on the `operation` tag. */
export type SilentFailureArea =
  | 'push'
  | 'email'
  | 'notification'
  | 'reminder'
  | 'job'
  | 'audit'
  | 'storage'
  | 'webhook'
  | 'payment'
  | 'realtime'
  | 'orders'
  | 'appointments';

export interface SilentFailureContext {
  /** How many items failed in this run (a per-run summary, never a list of ids). */
  count?: number;
}

interface Seen {
  at: number;
  suppressed: number;
}

const seen = new Map<string, Seen>();
let windowStart = 0;
let sentInWindow = 0;

/** Test helper: forget all dedupe state. */
export function resetSilentFailureState(): void {
  seen.clear();
  windowStart = 0;
  sentInWindow = 0;
}

const SAFE_TOKEN = /^[A-Za-z0-9_.:/-]{1,60}$/;

/** A short machine code or error class name; anything else (free text, ids, emails) becomes 'Error'. */
export function safeErrorCode(error: unknown): string {
  try {
    if (typeof error === 'string') return SAFE_TOKEN.test(error) ? error : 'Error';
    const e = error as { code?: unknown; name?: unknown } | null | undefined;
    for (const c of [e?.code, e?.name]) {
      if (typeof c === 'string' && SAFE_TOKEN.test(c)) return c;
      if (typeof c === 'number' && Number.isFinite(c)) return String(c);
    }
  } catch {
    /* hostile getter: fall through */
  }
  return 'Error';
}

/**
 * Report one swallowed failure. `area`+`operation` are fixed strings chosen by the caller (never
 * built from user input). Safe to call from anywhere, including catch blocks and cron loops.
 */
export function reportSilentFailure(
  area: SilentFailureArea,
  operation: string,
  error: unknown,
  context: SilentFailureContext = {},
  now: number = Date.now(),
): boolean {
  try {
    if (!Sentry.getClient()) return false;
    // Expected client errors (4xx) are never worth an event, same rule as the global filter.
    if (isExpectedClientError(error)) return false;

    const code = safeErrorCode(error);
    const fingerprint = [area, operation, code];
    const key = fingerprint.join('|');

    if (now - windowStart >= HOUR_MS) {
      windowStart = now;
      sentInWindow = 0;
    }
    const prior = seen.get(key);
    if (prior && now - prior.at < DEDUPE_WINDOW_MS) {
      prior.suppressed += 1;
      return false;
    }
    if (sentInWindow >= MAX_PER_HOUR) return false;
    if (!prior && seen.size >= MAX_FINGERPRINTS) seen.clear();

    const suppressed = prior?.suppressed ?? 0;
    seen.set(key, { at: now, suppressed: 0 });
    sentInWindow += 1;

    Sentry.withScope((scope) => {
      scope.setLevel('error');
      scope.setTag('area', area);
      scope.setTag('operation', `${area}.${operation}`);
      scope.setTag('error_code', code);
      scope.setFingerprint(fingerprint);
      const extra: Record<string, number> = {};
      if (typeof context.count === 'number' && Number.isFinite(context.count)) extra.count = context.count;
      if (suppressed > 0) extra.suppressedSincePrevious = suppressed;
      if (Object.keys(extra).length) scope.setContext('silent_failure', extra);
      Sentry.captureMessage(`Silent failure: ${area}.${operation}`);
    });
    return true;
  } catch {
    return false; // reporting must never affect the caller
  }
}
