// Sentry options as a pure function of the environment so they can be unit-tested
// (instrument.ts only calls Sentry.init with the result).

import type { NodeOptions } from '@sentry/nestjs';
import { resolveAppEnvName, sentryRelease, sentryTracesRate } from './config';
import { scrubEvent } from './sentry-scrub';
import { scrubLocationUrl } from './location-scrub';
import { HEALTH_PATH } from './config';
import { MessageRateLimiter, SENTRY_IGNORE_ERRORS, filterBreadcrumb, isNoiseEvent } from './sentry-noise';

type Env = Record<string, string | undefined>;

/** undefined when SENTRY_DSN is unset: Sentry is then never initialised (silent, no events). */
export function buildSentryOptions(env: Env = process.env, withOtel = false): NodeOptions | undefined {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return undefined;
  const limiter = new MessageRateLimiter();
  return {
    dsn,
    environment: resolveAppEnvName(env),
    release: sentryRelease(env),
    // With OpenTelemetry on, it owns traces; Sentry then only reports errors.
    tracesSampleRate: withOtel ? 0 : sentryTracesRate(env),
    sendDefaultPii: false,
    ignoreErrors: SENTRY_IGNORE_ERRORS,
    beforeBreadcrumb: filterBreadcrumb,
    beforeSend: (event, hint) => {
      if (isNoiseEvent(event) || !limiter.allow(event)) return null;
      return scrubEvent(event, hint);
    },
    beforeSendTransaction: (event) => {
      const url = event.request?.url;
      if (url && HEALTH_PATH.test(safePath(url))) return null;
      if (event.request?.url) event.request.url = scrubLocationUrl(event.request.url);
      if (typeof event.request?.query_string === 'string') {
        event.request.query_string = '[REDACTED]';
      }
      return event;
    },
  };
}

function safePath(url: string): string {
  try {
    return new URL(url, 'http://x').pathname;
  } catch {
    return url;
  }
}
