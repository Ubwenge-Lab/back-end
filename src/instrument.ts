// Observability bootstrap. Imported FIRST in main.ts (right after dotenv) so
// instrumentation patches modules before Nest loads them.
//   - Sentry: only when SENTRY_DSN is set.
//   - OpenTelemetry: only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
// With neither configured this file does nothing.

import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { otelEnabled, sentryProfilesRate } from './observability/config';
import { buildSentryOptions } from './observability/sentry-options';
import { startOtel } from './observability/otel';

const withOtel = otelEnabled();
const options = buildSentryOptions(process.env, withOtel);

if (options) {
  const profilesSampleRate = sentryProfilesRate();
  Sentry.init({
    ...options,
    ...(profilesSampleRate > 0 ? { profilesSampleRate } : {}),
    // Only console.error becomes a Sentry event (console.warn is operational noise, not an error).
    integrations: (defaults) => {
      const extra = [
        ...(profilesSampleRate > 0 ? [nodeProfilingIntegration()] : []),
        Sentry.captureConsoleIntegration({ levels: ['error'] }),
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
    // When we run our own OpenTelemetry SDK, Sentry must not install a second tracer provider.
    skipOpenTelemetrySetup: withOtel,
  });
}

if (withOtel) {
  startOtel();
}
