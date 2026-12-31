// src/logger/logger.module.ts
// Global logger module — configures Winston for the entire application

import { Global, Module } from '@nestjs/common';
import {
  WinstonModule,
  utilities as nestWinstonModuleUtilities,
} from 'nest-winston';
import * as winston from 'winston';
import { getCorrelationId } from './correlation.storage';
import { otelEnabled } from '../observability/config';
import { activeTraceId } from '../observability/trace-context';
import { OtelLogTransport } from '../observability/otel-log-transport';
import {
  REDACTED,
  isSensitiveKey,
  redactDeep,
  redactString,
} from '../observability/redact';

// Redaction rules live in ../observability/redact (shared with Sentry scrubbing).
// Every object logged (message or metadata) is deep-copied with sensitive keys
// (passwords, tokens, OTP/reset codes, auth headers, cookies, card/phone/ID numbers)
// replaced by [REDACTED]. Matching is case-insensitive and recursive.

// Custom format that injects correlationId into every log line
export const correlationFormat = winston.format((info) => {
  info.correlationId = getCorrelationId() || 'SYSTEM';
  // A log field (never a Loki label) so a log line links to its trace.
  const traceId = activeTraceId();
  if (traceId) info.traceId = traceId;
  return info;
});

// Logic handling two cases: logger.log({password: '...'}) -> Object passed as message; Extra metadata fields on the log record

export const redactFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    info.message = redactString(info.message);
  }
  if (typeof info.message === 'object' && info.message !== null) {
    info.message = redactDeep(info.message) as string;
  }

  // Metadata redaction for keys present at the same level as message
  const systemKeys = new Set([
    'level',
    'message',
    'timestamp',
    'correlationId',
    'traceId',
    'ms',
    'context',
    'stack',
    'splat',
  ]);

  for (const key of Object.keys(info)) {
    if (systemKeys.has(key)) continue;
    if (isSensitiveKey(key)) {
      (info as Record<string, unknown>)[key] = REDACTED;
    } else {
      (info as Record<string, unknown>)[key] = redactDeep(
        (info as Record<string, unknown>)[key],
      );
    }
  }

  return info;
});

const isProduction = process.env.NODE_ENV === 'production';

@Global()
@Module({
  imports: [
    WinstonModule.forRoot({
      level: isProduction ? 'info' : 'debug',
      transports: [
        new winston.transports.Console({
          format: isProduction
            ? // Production: structured JSON for log aggregators (Datadog, ELK, etc.)
              winston.format.combine(
                correlationFormat(),
                redactFormat(),
                winston.format.timestamp(),
                winston.format.json(),
              )
            : // Development: colorized, human-readable output
              winston.format.combine(
                correlationFormat(),
                redactFormat(),
                winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
                winston.format.ms(),
                nestWinstonModuleUtilities.format.nestLike('E-Vuze', {
                  colors: true,
                  prettyPrint: true,
                }),
              ),
        }),
        // Ship logs to Grafana only when OpenTelemetry is configured; redacted like the console output.
        ...(otelEnabled()
          ? [
              new OtelLogTransport({
                format: winston.format.combine(
                  correlationFormat(),
                  redactFormat(),
                ),
              }),
            ]
          : []),
      ],
    }),
  ],
  exports: [WinstonModule],
})
export class LoggerModule {}
