// Thin, lazy bridge to the active OpenTelemetry span. Everything is a no-op unless OTEL is
// enabled, and @opentelemetry/api is only required then (nothing OTEL is loaded when disabled).

import { otelEnabled } from './config';

type OtelApi = typeof import('@opentelemetry/api');
let api: OtelApi | null | undefined;

function loadApi(): OtelApi | null {
  if (!otelEnabled()) return null;
  if (api === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      api = require('@opentelemetry/api') as OtelApi;
    } catch {
      api = null;
    }
  }
  return api;
}

/** Trace id of the active span (32 hex chars), or undefined when OTEL is off or no span is active. */
export function activeTraceId(): string | undefined {
  const otel = loadApi();
  if (!otel) return undefined;
  const ctx = otel.trace.getActiveSpan()?.spanContext();
  return ctx && otel.isSpanContextValid(ctx) ? ctx.traceId : undefined;
}

/** Sets a span attribute on the active span (no-op when OTEL is off). Never throws. */
export function setActiveSpanAttribute(key: string, value: string): void {
  try {
    loadApi()?.trace.getActiveSpan()?.setAttribute(key, value);
  } catch {
    // tracing must never affect a request
  }
}

/** Test hook: forget the cached api so a changed environment is re-read. */
export function _resetTraceContextForTests(): void {
  api = undefined;
}
