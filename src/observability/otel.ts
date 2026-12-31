// OpenTelemetry bootstrap. Does nothing unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
// Standard OTEL_* variables are honoured by the SDK and exporters themselves
// (OTEL_EXPORTER_OTLP_HEADERS carries the Grafana token; it is never read or logged here).

import type { NodeSDK } from '@opentelemetry/sdk-node';
import { hostname } from 'os';
import { HEALTH_PATH, otelEnabled, resolveAppEnvName } from './config';
import { scrubSpanLocation } from './location-scrub';
import { buildMetricViews } from './otel-views';

export interface StartOtelOptions {
  /** Extra span processors / propagators etc. contributed by Sentry when it is enabled. */
  sentry?: boolean;
}

let sdk: NodeSDK | null = null;

export function isOtelRunning(): boolean {
  return sdk !== null;
}

/** Starts the SDK when configured. Returns null (and loads nothing heavy) when disabled. */
export function startOtel(
  env: NodeJS.ProcessEnv = process.env,
): NodeSDK | null {
  if (!otelEnabled(env) || sdk) return sdk;

  /* eslint-disable @typescript-eslint/no-require-imports */
  // Lazy requires keep startup identical when disabled.
  const { NodeSDK } =
    require('@opentelemetry/sdk-node') as typeof import('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } =
    require('@opentelemetry/exporter-trace-otlp-proto') as typeof import('@opentelemetry/exporter-trace-otlp-proto');
  const { OTLPMetricExporter } =
    require('@opentelemetry/exporter-metrics-otlp-proto') as typeof import('@opentelemetry/exporter-metrics-otlp-proto');
  const sdkMetrics =
    require('@opentelemetry/sdk-metrics') as typeof import('@opentelemetry/sdk-metrics');
  const { PeriodicExportingMetricReader } = sdkMetrics;
  const { HttpInstrumentation } =
    require('@opentelemetry/instrumentation-http') as typeof import('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation } =
    require('@opentelemetry/instrumentation-express') as typeof import('@opentelemetry/instrumentation-express');
  const { NestInstrumentation } =
    require('@opentelemetry/instrumentation-nestjs-core') as typeof import('@opentelemetry/instrumentation-nestjs-core');
  const { PgInstrumentation } =
    require('@opentelemetry/instrumentation-pg') as typeof import('@opentelemetry/instrumentation-pg');
  const { PrismaInstrumentation } =
    require('@prisma/instrumentation') as typeof import('@prisma/instrumentation');
  const { OTLPLogExporter } =
    require('@opentelemetry/exporter-logs-otlp-proto') as typeof import('@opentelemetry/exporter-logs-otlp-proto');
  const { BatchLogRecordProcessor } =
    require('@opentelemetry/sdk-logs') as typeof import('@opentelemetry/sdk-logs');
  const { resourceFromAttributes } =
    require('@opentelemetry/resources') as typeof import('@opentelemetry/resources');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const resource = resourceFromAttributes({
    'service.name': env.OTEL_SERVICE_NAME?.trim() || 'evuze-api',
    // Grafana Application Observability needs namespace + instance id besides name/environment.
    'service.namespace': env.OTEL_SERVICE_NAMESPACE?.trim() || 'evuze',
    'service.instance.id': env.RENDER_INSTANCE_ID || env.HOSTNAME || hostname(),
    'host.name': hostname(),
    'deployment.environment': resolveAppEnvName(env),
    ...(env.RENDER_GIT_COMMIT || env.GIT_SHA
      ? { 'service.version': (env.RENDER_GIT_COMMIT || env.GIT_SHA) as string }
      : {}),
  });

  const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL);
  sdk = new NodeSDK({
    resource,
    traceExporter: new OTLPTraceExporter(),
    // Application logs (already redacted) are forwarded by OtelLogTransport.
    logRecordProcessors: [
      new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
    ],
    // Bounded labels and SLO-aligned buckets for the HTTP histograms; DB client metrics dropped.
    views: buildMetricViews(sdkMetrics),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis:
          Number.isFinite(interval) && interval >= 1000 ? interval : 30000,
      }),
    ],
    instrumentations: [
      new HttpInstrumentation({
        // Never trace health probes.
        ignoreIncomingRequestHook: (req) => HEALTH_PATH.test(req.url ?? ''),
        // lat/lng query params (caller position) must never reach the trace backend.
        requestHook: (span, request) => scrubSpanLocation(span, request),
      }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      new PgInstrumentation(),
      // Prisma 6 tracing is GA (no preview feature): spans for prisma:client:operation and the engine's db queries.
      new PrismaInstrumentation(),
    ],
  });
  sdk.start();

  const shutdown = () => {
    sdk?.shutdown().catch(() => undefined);
  };
  process.once('SIGTERM', shutdown);
  process.once('beforeExit', shutdown);
  return sdk;
}
