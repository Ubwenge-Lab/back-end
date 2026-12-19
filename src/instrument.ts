// Observability bootstrap. Imported FIRST in main.ts (right after dotenv) so
// instrumentation patches modules before Nest loads them.
//   - Sentry: only when SENTRY_DSN is set.
//   - OpenTelemetry: only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
// With neither configured this file does nothing.

import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import {
  otelEnabled,
  resolveAppEnvName,
  sentryProfilesRate,
  sentryRelease,
  sentryTracesRate,
} from './observability/config';
import { scrubEvent } from './observability/sentry-scrub';
import { startOtel } from './observability/otel';

const dsn = process.env.SENTRY_DSN?.trim();
const withOtel = otelEnabled();

if (dsn) {
  const profilesSampleRate = sentryProfilesRate();
  Sentry.init({
    dsn,
    environment: resolveAppEnvName(),
    release: sentryRelease(),
    // When OpenTelemetry (Grafana) is on, it owns traces; Sentry then only reports errors.
    tracesSampleRate: withOtel ? 0 : sentryTracesRate(),
    ...(profilesSampleRate > 0 ? { profilesSampleRate } : {}),
    sendDefaultPii: false,
    // Only warnings and errors written to the console become Sentry events.
    integrations: (defaults) => {
      const extra = [
        ...(profilesSampleRate > 0 ? [nodeProfilingIntegration()] : []),
        Sentry.captureConsoleIntegration({ levels: ['warn', 'error'] }),
      ];
      if (!withOtel) return [...defaults, ...extra];
      // OpenTelemetry owns tracing: drop Sentry's own span-producing integrations so
      // requests are not instrumented twice (keep http breadcrumbs, without spans).
      const spanProducers = /^(Http|Express|Postgres|Prisma|Nest|Fastify|Koa|Hapi|Connect|Graphql|Mongo|Mongoose|Mysql|Mysql2|Redis|Kafka|Amqplib|Dataloader|GenericPool|Knex|Tedious|LruMemoizer|VercelAI|OpenAI|Anthropic|GoogleGenAI|LangChain|LangGraph|FirebaseIntegration|NodeFetch)$/i;
      return [
        ...defaults.filter((i) => !spanProducers.test(i.name)),
        Sentry.httpIntegration({ spans: false }),
        ...extra,
      ];
    },
    beforeSend: (event, hint) => scrubEvent(event, hint),
    // When we run our own OpenTelemetry SDK, Sentry must not install a second tracer provider.
    // (Sentry then does error reporting only; no @sentry/opentelemetry wiring.)
    skipOpenTelemetrySetup: withOtel,
  });
}

if (withOtel) {
  startOtel();
}
