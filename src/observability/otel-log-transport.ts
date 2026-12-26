// Forwards Winston log lines to the OpenTelemetry Logs API so they reach Grafana (Loki).
// Only used when OTEL is enabled. Lines must already be redacted: this transport is
// registered with the same redaction format as the console transport.
import Transport from 'winston-transport';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

const LEVELS: Record<string, [SeverityNumber, string]> = {
  error: [SeverityNumber.ERROR, 'ERROR'],
  warn: [SeverityNumber.WARN, 'WARN'],
  info: [SeverityNumber.INFO, 'INFO'],
  http: [SeverityNumber.INFO, 'INFO'],
  verbose: [SeverityNumber.DEBUG, 'DEBUG'],
  debug: [SeverityNumber.DEBUG, 'DEBUG'],
  silly: [SeverityNumber.TRACE, 'TRACE'],
};

export class OtelLogTransport extends Transport {
  log(info: Record<string, unknown>, next: () => void): void {
    try {
      const [severityNumber, severityText] =
        LEVELS[String(info.level)] ?? LEVELS.info;
      const body =
        typeof info.message === 'string'
          ? info.message
          : JSON.stringify(info.message);
      const attributes: Record<string, string> = {};
      if (info.context) attributes.context = String(info.context);
      if (info.correlationId)
        attributes.correlationId = String(info.correlationId);
      logs
        .getLogger('evuze-api')
        .emit({ severityNumber, severityText, body, attributes });
    } catch {
      // Logging must never throw.
    }
    next();
  }
}
