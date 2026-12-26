import 'reflect-metadata';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { trace, context } from '@opentelemetry/api';
import { CorrelationIdMiddleware } from '../logger/correlation-id.middleware';
import { correlationFormat } from '../logger/logger.module';
import { activeTraceId, setActiveSpanAttribute, _resetTraceContextForTests } from './trace-context';

jest.mock('uuid', () => ({ v4: () => 'uuid-fallback-0001' }));

const OLD = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
afterEach(() => {
  if (OLD === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = OLD;
  _resetTraceContextForTests();
});

function run(mw: CorrelationIdMiddleware, id?: string) {
  const req: any = { headers: id ? { 'x-request-id': id } : {} };
  const res: any = { setHeader: jest.fn() };
  mw.use(req, res, () => undefined);
  return req.correlationId as string;
}

describe('trace context (OTEL off)', () => {
  it('is a no-op and never touches @opentelemetry/api', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    jest.isolateModules(() => {
      jest.doMock('@opentelemetry/api', () => {
        throw new Error('must not be loaded when OTEL is off');
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const tc = require('./trace-context');
      expect(tc.activeTraceId()).toBeUndefined();
      expect(() => tc.setActiveSpanAttribute('app.request_id', 'x')).not.toThrow();
    });
    jest.dontMock('@opentelemetry/api');
  });

  it('log format has no traceId and the middleware still works', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const info: any = correlationFormat().transform({ level: 'info', message: 'm' } as any);
    expect(info.traceId).toBeUndefined();
    expect(run(new CorrelationIdMiddleware(), 'abcdef123456')).toBe('abcdef123456');
  });
});

describe('trace context (OTEL on, in-memory exporter)', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  beforeAll(() => provider.register());
  afterAll(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });
  beforeEach(() => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    _resetTraceContextForTests();
    exporter.reset();
  });

  it('sets app.request_id on the active span', () => {
    const tracer = provider.getTracer('t');
    tracer.startActiveSpan('req', (span) => {
      run(new CorrelationIdMiddleware(), 'req-abcdef-123');
      span.end();
    });
    const spans = exporter.getFinishedSpans();
    expect(spans[0].attributes['app.request_id']).toBe('req-abcdef-123');
  });

  it('exposes the trace id and adds it to log lines as a field', () => {
    const tracer = provider.getTracer('t');
    tracer.startActiveSpan('req', (span) => {
      const id = activeTraceId();
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).toBe(span.spanContext().traceId);
      const info: any = correlationFormat().transform({ level: 'info', message: 'm' } as any);
      expect(info.traceId).toBe(id);
      setActiveSpanAttribute('k', 'v');
      span.end();
    });
  });

  it('returns undefined outside a span', () => {
    expect(activeTraceId()).toBeUndefined();
  });
});
