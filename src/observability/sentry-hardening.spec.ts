import 'reflect-metadata';
import * as Sentry from '@sentry/nestjs';
import {
  BadRequestException,
  HttpException,
  InternalServerErrorException,
} from '@nestjs/common';
import { buildSentryOptions } from './sentry-options';
import {
  captureServerError,
  hashUserId,
  shouldReportToSentry,
} from './sentry-context';
import { acceptRequestId } from './request-id';
import { redactString } from './redact';
import { GlobalExceptionFilter } from '../common/filters/global-exception.filter';

jest.mock('uuid', () => ({ v4: () => 'uuid-fallback-0001' }));

const DSN = 'http://public@localhost:9/1';

describe('buildSentryOptions', () => {
  it('is undefined (Sentry never initialised, no events) without a DSN', () => {
    expect(buildSentryOptions({})).toBeUndefined();
    expect(buildSentryOptions({ SENTRY_DSN: '   ' })).toBeUndefined();
  });

  it('sets environment, release, PII off and a low default trace rate', () => {
    const o = buildSentryOptions({
      SENTRY_DSN: DSN,
      APP_ENV: 'staging',
      RENDER_GIT_COMMIT: 'abc123',
    })!;
    expect(o.environment).toBe('staging');
    expect(o.release).toBe('abc123');
    expect(o.sendDefaultPii).toBe(false);
    expect(o.tracesSampleRate).toBe(0.1);
    expect(
      buildSentryOptions({ SENTRY_DSN: DSN, APP_ENV: 'production' })!
        .environment,
    ).toBe('production');
  });

  it('trace rate comes from SENTRY_TRACES_SAMPLE_RATE and is 0 when OpenTelemetry owns traces', () => {
    expect(
      buildSentryOptions({
        SENTRY_DSN: DSN,
        SENTRY_TRACES_SAMPLE_RATE: '0.25',
      })!.tracesSampleRate,
    ).toBe(0.25);
    expect(
      buildSentryOptions({ SENTRY_DSN: DSN }, true)!.tracesSampleRate,
    ).toBe(0);
  });

  it('drops health transactions and scrubs lat/lng from transaction urls', () => {
    const o = buildSentryOptions({ SENTRY_DSN: DSN })!;
    const bt = o.beforeSendTransaction as (e: any, h: any) => any;
    expect(
      bt({ request: { url: 'https://x/api/health/live' } }, {}),
    ).toBeNull();
    const kept = bt(
      {
        request: {
          url: 'https://x/api/pharmacies/nearby?lat=1.9&lng=30.1&q=a',
        },
      },
      {},
    );
    expect(kept.request.url).toContain('lat=[REDACTED]');
    expect(kept.request.url).toContain('lng=[REDACTED]');
  });
});

describe('real client with a mock transport', () => {
  const envelopes: string[] = [];
  beforeAll(() => {
    const options = buildSentryOptions({
      SENTRY_DSN: DSN,
      APP_ENV: 'staging',
      RENDER_GIT_COMMIT: 'rel1',
    })!;
    Sentry.init({
      ...options,
      defaultIntegrations: false,
      integrations: [],
      skipOpenTelemetrySetup: true,
      transport: () => ({
        send: async (env: any) => {
          const text = JSON.stringify(env);
          if (!text.includes('client_report')) envelopes.push(text);
          return {};
        },
        flush: async () => true,
      }),
    } as any);
  });
  afterAll(async () => {
    await Sentry.close(500);
  });
  beforeEach(() => {
    envelopes.length = 0;
  });

  it('sends a 5xx with requestId/role tags, hashed user id, no PII, scrubbed headers', async () => {
    Sentry.withScope((scope) => {
      scope.setContext('req', {
        authorization: 'Bearer abc.def.ghi',
        note: 'url https://r2.example/doc?X-Amz-Signature=deadbeef&X-Amz-Credential=zzz',
      });
      captureServerError(
        new InternalServerErrorException('boom'),
        { user: { sub: 'user-123', role: 'PHARMACIST' } },
        'req-12345678',
        '/api/orders',
      );
    });
    await Sentry.flush(1000);
    expect(envelopes).toHaveLength(1);
    const body = envelopes[0];
    expect(body).toContain('"requestId":"req-12345678"');
    expect(body).toContain('"role":"PHARMACIST"');
    expect(body).toContain(hashUserId('user-123'));
    expect(body).toContain('"environment":"staging"');
    expect(body).toContain('"release":"rel1"');
    expect(body).not.toContain('user-123');
    expect(body).not.toContain('deadbeef');
    expect(body).not.toContain('abc.def.ghi');
  });

  const host = (req: any, res: any) =>
    ({
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    }) as any;
  const mkFilter = () => {
    const json = jest.fn();
    const res: any = { status: jest.fn().mockReturnValue({ json }) };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const email = {
      sendSuperAdminAlert: jest.fn().mockResolvedValue(undefined),
    };
    return {
      json,
      res,
      audit,
      filter: new GlobalExceptionFilter(
        { get: jest.fn() } as any,
        email as any,
        audit as any,
      ),
    };
  };

  it('filter: response correlationId == request id == audit target == Sentry requestId tag', async () => {
    const { filter, res, json, audit } = mkFilter();
    filter.catch(
      new Error('kaboom'),
      host(
        {
          correlationId: 'req-abcdef12',
          url: '/api/x',
          method: 'GET',
          user: { sub: 'u', role: 'DOCTOR' },
        },
        res,
      ),
    );
    await Sentry.flush(1000);
    expect(json.mock.calls[0][0].correlationId).toBe('req-abcdef12');
    expect(audit.log.mock.calls[0][0].targetId).toBe('req-abcdef12');
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toContain('"requestId":"req-abcdef12"');
    expect(envelopes[0]).toContain('"role":"DOCTOR"');
  });

  it('filter: a 404 produces no Sentry event; a 503 does', async () => {
    const { filter, res } = mkFilter();
    filter.catch(
      new HttpException('nf', 404),
      host(
        { correlationId: 'req-abcdef12', url: '/api/x', method: 'GET' },
        res,
      ),
    );
    await Sentry.flush(1000);
    expect(envelopes).toHaveLength(0);
    filter.catch(
      new HttpException('down', 503),
      host(
        { correlationId: 'req-abcdef34', url: '/api/x', method: 'GET' },
        res,
      ),
    );
    await Sentry.flush(1000);
    expect(envelopes).toHaveLength(1);
  });

  it('does not send 4xx client errors through the filter path', async () => {
    expect(shouldReportToSentry(new BadRequestException(), 400)).toBe(false);
    expect(shouldReportToSentry(new HttpException('x', 404), 404)).toBe(false);
    expect(shouldReportToSentry(new HttpException('x', 503), 503)).toBe(true);
    expect(shouldReportToSentry(new TypeError('x'), 500)).toBe(true);
    // even if something captures a 4xx directly, beforeSend drops it
    Sentry.captureException(new BadRequestException('nope'));
    await Sentry.flush(1000);
    expect(envelopes).toHaveLength(0);
  });
});

describe('request id + string scrubbing', () => {
  it('accepts only safe client request ids', () => {
    expect(acceptRequestId('abcd-1234-efgh')).toBe('abcd-1234-efgh');
    expect(acceptRequestId('short')).toBeUndefined();
    expect(acceptRequestId('bad id with spaces')).toBeUndefined();
    expect(acceptRequestId('<script>alert(1)</script>')).toBeUndefined();
    expect(acceptRequestId(undefined)).toBeUndefined();
  });
  it('redacts presigned URLs in free text', () => {
    expect(
      redactString(
        'GET https://b.r2.cloudflarestorage.com/k?X-Amz-Signature=abc ok',
      ),
    ).toBe('GET [REDACTED_URL] ok');
  });
  it('hashUserId is stable, keyed and idempotent', () => {
    const h = hashUserId('u1', {});
    expect(h).toMatch(/^h_[0-9a-f]{16}$/);
    expect(hashUserId('u1', {})).toBe(h);
    expect(hashUserId('u1', { SENTRY_USER_HASH_KEY: 'other' })).not.toBe(h);
    expect(hashUserId(h)).toBe(h);
  });
});
