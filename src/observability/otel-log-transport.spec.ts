import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import * as winston from 'winston';
import { OtelLogTransport } from './otel-log-transport';

describe('OtelLogTransport', () => {
  const emitted: any[] = [];
  beforeAll(() => {
    logs.setGlobalLoggerProvider({
      getLogger: () => ({ emit: (r: any) => emitted.push(r) }),
    } as any);
  });

  it('forwards level, message and safe attributes only', () => {
    const log = winston.createLogger({ transports: [new OtelLogTransport()] });
    log.error('payment failed', {
      context: 'Payments',
      correlationId: 'c1',
      password: 'SuperSecret123',
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      severityNumber: SeverityNumber.ERROR,
      severityText: 'ERROR',
      body: 'payment failed',
      attributes: { context: 'Payments', correlationId: 'c1' },
    });
    expect(JSON.stringify(emitted[0])).not.toContain('SuperSecret123');
  });

  it('never throws when the logs API fails', () => {
    logs.setGlobalLoggerProvider({
      getLogger: () => {
        throw new Error('boom');
      },
    } as any);
    const log = winston.createLogger({ transports: [new OtelLogTransport()] });
    expect(() => log.info('hello')).not.toThrow();
  });
});
