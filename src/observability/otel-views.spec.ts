import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import * as sdkMetrics from '@opentelemetry/sdk-metrics';
import { HTTP_DURATION_BUCKETS_SECONDS, buildMetricViews } from './otel-views';

async function collect(record: (meter: ReturnType<MeterProvider['getMeter']>) => void) {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const provider = new MeterProvider({
    views: buildMetricViews(sdkMetrics),
    readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
  });
  record(provider.getMeter('test'));
  await provider.forceFlush();
  const metrics = exporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics);
  await provider.shutdown();
  return metrics;
}

const FORBIDDEN = /user|request[._]?id|order|patient|email|trace|session|url|address|peer|agent|port|protocol/i;

describe('OTEL metric views', () => {
  it('keeps only method, route and status on the server duration histogram, with SLO buckets', async () => {
    const metrics = await collect((meter) => {
      const h = meter.createHistogram('http.server.request.duration', { unit: 's' });
      h.record(0.05, {
        'http.request.method': 'GET',
        'http.route': '/api/orders/:id',
        'http.response.status_code': 200,
        'server.address': 'evil-host.example',
        'url.scheme': 'https',
        'network.protocol.version': '1.1',
        'user.id': 'u-123',
        'app.request_id': 'req-123',
        'order.id': 'o-9',
        'error.type': '500',
      });
    });
    const m = metrics.find((x) => x.descriptor.name === 'http.server.request.duration')!;
    expect(m.dataPoints).toHaveLength(1);
    const dp = m.dataPoints[0] as any;
    expect(Object.keys(dp.attributes).sort()).toEqual(
      ['http.request.method', 'http.response.status_code', 'http.route'].sort(),
    );
    for (const k of Object.keys(dp.attributes)) expect(k).not.toMatch(FORBIDDEN);
    expect(dp.value.buckets.boundaries).toEqual(HTTP_DURATION_BUCKETS_SECONDS);
    expect(dp.value.buckets.boundaries).toContain(0.8);
    expect(dp.value.buckets.boundaries).toContain(1.5);
  });

  it('a hostile Host header or raw id cannot create series: label sets are capped', async () => {
    const metrics = await collect((meter) => {
      const h = meter.createHistogram('http.server.request.duration', { unit: 's' });
      for (let i = 0; i < 2000; i++) {
        h.record(0.01, {
          'http.request.method': 'GET',
          'http.route': `/r/${i}`, // worst case: a unique route per request
          'http.response.status_code': 200,
          'server.address': `h${i}.example`,
        });
      }
    });
    const m = metrics.find((x) => x.descriptor.name === 'http.server.request.duration')!;
    expect(m.dataPoints.length).toBeLessThanOrEqual(401);
  });

  it('client histogram keeps only method, status and host; db client metrics are dropped', async () => {
    const metrics = await collect((meter) => {
      meter.createHistogram('http.client.request.duration').record(0.2, {
        'http.request.method': 'POST',
        'http.response.status_code': 200,
        'server.address': 'api.example.test',
        'url.full': 'https://api.example.test/x?token=abc',
        'user.id': 'u1',
      });
      meter.createHistogram('db.client.operation.duration').record(0.01, {
        'db.query.text': 'SELECT * FROM "User" WHERE email = $1',
        'db.system.name': 'postgresql',
      });
    });
    const c = metrics.find((x) => x.descriptor.name === 'http.client.request.duration')!;
    expect(Object.keys((c.dataPoints[0] as any).attributes).sort()).toEqual(
      ['http.request.method', 'http.response.status_code', 'server.address'].sort(),
    );
    expect(metrics.find((x) => x.descriptor.name.startsWith('db.client'))).toBeUndefined();
  });

  it('custom business counters keep their closed label set untouched', async () => {
    const metrics = await collect((meter) => {
      meter.createCounter('evuze_payments_settled_total').add(1, { outcome: 'success' });
    });
    const m = metrics.find((x) => x.descriptor.name === 'evuze_payments_settled_total')!;
    expect((m.dataPoints[0] as any).attributes).toEqual({ outcome: 'success' });
  });
});
