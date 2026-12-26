// Keeps Sentry quota for real problems: drops known noise and rate-limits identical messages.
// Real 5xx and unexpected exceptions (events with an exception) are never rate-limited here.

import type { Breadcrumb, ErrorEvent } from '@sentry/core';

/** Message prefixes that are operational chatter, never errors. */
export const NOISE_MESSAGE = /^\s*(prisma:query\b|(GEMINI_API_KEY|RESEND_API_KEY)\b)/i;

export const SENTRY_IGNORE_ERRORS: RegExp[] = [/^\s*prisma:query\b/i, /^\s*(GEMINI_API_KEY|RESEND_API_KEY)\b/i];

function messageOf(event: ErrorEvent): string {
  return event.message ?? event.exception?.values?.[0]?.value ?? '';
}

export function isNoiseEvent(event: ErrorEvent): boolean {
  return NOISE_MESSAGE.test(messageOf(event));
}

/** Drops console/prisma query breadcrumbs (they also bloat every event). */
export function filterBreadcrumb(b: Breadcrumb): Breadcrumb | null {
  if (typeof b.message === 'string' && /^\s*prisma:query\b/i.test(b.message)) return null;
  return b;
}

/** At most `max` identical message-only events per `windowMs` (console-captured logs, no exception). */
export class MessageRateLimiter {
  private seen = new Map<string, { start: number; n: number }>();

  constructor(
    private readonly max = 3,
    private readonly windowMs = 10 * 60_000,
    private readonly maxKeys = 200,
  ) {}

  allow(event: ErrorEvent, now = Date.now()): boolean {
    if (event.exception?.values?.length) return true; // real exceptions keep flowing
    const key = messageOf(event).replace(/[0-9a-f]{8,}|\d+/gi, '#').slice(0, 200);
    if (!key) return true;
    const cur = this.seen.get(key);
    if (!cur || now - cur.start >= this.windowMs) {
      if (this.seen.size >= this.maxKeys) this.seen.clear();
      this.seen.set(key, { start: now, n: 1 });
      return true;
    }
    cur.n += 1;
    return cur.n <= this.max;
  }
}
