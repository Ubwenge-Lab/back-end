// Metric Views: bound label cardinality and fix histogram buckets. Pure function of the
// sdk-metrics module so the SDK is only required when OpenTelemetry is enabled.

import type * as SdkMetrics from '@opentelemetry/sdk-metrics';
import type { ViewOptions } from '@opentelemetry/sdk-metrics';

/** Seconds. 0.8 and 1.5 are bucket edges so the 800 ms / 1.5 s SLO thresholds are exact. */
export const HTTP_DURATION_BUCKETS_SECONDS = [0.1, 0.3, 0.8, 1.5, 5];

/** The only labels a server request histogram may carry. No host, URL, address, protocol or ids. */
export const HTTP_SERVER_ATTRIBUTES = ['http.request.method', 'http.route', 'http.response.status_code'];
export const HTTP_CLIENT_ATTRIBUTES = ['http.request.method', 'http.response.status_code', 'server.address'];

/** Max distinct label sets per instrument; extra ones collapse into the SDK's overflow series. */
export const HTTP_SERVER_CARDINALITY_LIMIT = 400;
export const HTTP_CLIENT_CARDINALITY_LIMIT = 100;

export function buildMetricViews(m: typeof SdkMetrics): ViewOptions[] {
  const histogram = {
    type: m.AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
    options: { boundaries: HTTP_DURATION_BUCKETS_SECONDS, recordMinMax: true },
  } as const;
  return [
    {
      instrumentName: 'http.server.request.duration',
      attributesProcessors: [m.createAllowListAttributesProcessor(HTTP_SERVER_ATTRIBUTES)],
      aggregation: histogram,
      aggregationCardinalityLimit: HTTP_SERVER_CARDINALITY_LIMIT,
    },
    {
      instrumentName: 'http.client.request.duration',
      attributesProcessors: [m.createAllowListAttributesProcessor(HTTP_CLIENT_ATTRIBUTES)],
      aggregation: histogram,
      aggregationCardinalityLimit: HTTP_CLIENT_CARDINALITY_LIMIT,
    },
    // Database client metrics are not exported at all: they can carry statement text or names.
    { instrumentName: 'db.client.*', aggregation: { type: m.AggregationType.DROP } },
  ];
}
