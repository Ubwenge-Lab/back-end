// Business counters. They use the OpenTelemetry API only, so they are no-ops
// unless the SDK was started (OTEL_EXPORTER_OTLP_ENDPOINT set).
// Cardinality rule: labels are a closed set of outcomes. Never ids, names or amounts.

import { metrics, type Counter } from '@opentelemetry/api';

type Outcome = 'success' | 'failed';
const meter = () => metrics.getMeter('evuze-api');

const cache = new Map<string, Counter>();
function counter(name: string, description: string): Counter {
  let c = cache.get(name);
  if (!c) {
    c = meter().createCounter(name, { description });
    cache.set(name, c);
  }
  return c;
}

export const obsMetrics = {
  orderCreated: () => counter('evuze_orders_created_total', 'Orders created').add(1),
  paymentInitiated: () => counter('evuze_payments_initiated_total', 'Payments initiated').add(1),
  paymentSettled: (outcome: Outcome) =>
    counter('evuze_payments_settled_total', 'Payments settled by outcome').add(1, { outcome }),
  loginFailure: (outcome: 'invalid_credentials' | 'inactive') =>
    counter('evuze_login_failures_total', 'Failed logins by outcome').add(1, { outcome }),
};
