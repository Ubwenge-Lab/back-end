import type { ErrorEvent, EventHint } from '@sentry/core';
import { HttpException } from '@nestjs/common';
import { scrubLocationQuery, scrubLocationUrl } from './location-scrub';
import { REDACTED, isSensitiveKey, redactDeep, redactString } from './redact';
import { hashUserId } from './sentry-context-hash';

const AUTH_PATH = /\/auth(\/|$|\?)/i;

function scrubHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    const key = k.toLowerCase();
    out[k] =
      key === 'authorization' || key === 'cookie' || key === 'set-cookie' || key === 'proxy-authorization' || isSensitiveKey(k)
        ? REDACTED
        : v;
  }
  return out;
}

/** Applies redactString to every string leaf (signed URLs, bearer tokens, JWTs in free text). */
function redactStrings<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactStrings(v, depth + 1)) as unknown as T;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactStrings(v, depth + 1)]),
  ) as T;
}

/** True for expected client errors (HttpException with status < 500). */
export function isExpectedClientError(error: unknown): boolean {
  if (error instanceof HttpException) return error.getStatus() < 500;
  const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Sentry beforeSend: drops 4xx HttpExceptions and scrubs secrets/PII.
 * Returns null to drop the event.
 */
export function scrubEvent<T extends ErrorEvent>(event: T, hint?: EventHint): T | null {
  if (hint?.originalException && isExpectedClientError(hint.originalException)) return null;

  const req = event.request;
  if (req) {
    if (req.headers) req.headers = scrubHeaders(req.headers) as typeof req.headers;
    if (req.cookies) req.cookies = {};
    // The caller's position (lat/lng) is never sent anywhere.
    if (req.url) req.url = scrubLocationUrl(req.url);
    if (typeof req.query_string === 'string') {
      req.query_string = scrubLocationQuery(req.query_string);
    }
    const url = req.url ?? '';
    if (AUTH_PATH.test(url)) {
      delete req.data;
      if (req.query_string) req.query_string = REDACTED;
    } else if (req.data !== undefined) {
      req.data = redactDeep(req.data) as typeof req.data;
    }
  }
  if (event.extra) event.extra = redactStrings(redactDeep(event.extra)) as typeof event.extra;
  if (event.contexts) event.contexts = redactStrings(redactDeep(event.contexts)) as typeof event.contexts;
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      ...(b.message ? { message: redactString(b.message) } : {}),
      ...(b.data ? { data: redactStrings(redactDeep(b.data)) as typeof b.data } : {}),
    }));
  }
  if (event.message) event.message = redactString(event.message);
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = redactString(ex.value);
  }
  if (event.user) {
    // Keep only a keyed hash of the id; never the raw id, email, phone, name or ip.
    event.user = event.user.id ? { id: hashUserId(String(event.user.id)) } : undefined;
  }
  return event;
}
