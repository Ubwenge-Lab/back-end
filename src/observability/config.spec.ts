import { sentryTracesRate, sentryProfilesRate, sentryRelease, otelEnabled, parseRate, resolveAppEnvName } from './config';

describe('observability config', () => {
  it('traces rate defaults: 1.0 dev, 0.1 staging/production, env override', () => {
    expect(sentryTracesRate({ NODE_ENV: 'development' })).toBe(1.0);
    expect(sentryTracesRate({ NODE_ENV: 'production', APP_ENV: 'staging' })).toBe(0.1);
    expect(sentryTracesRate({ NODE_ENV: 'production' })).toBe(0.1);
    expect(sentryTracesRate({ NODE_ENV: 'production', SENTRY_TRACES_SAMPLE_RATE: '0.5' })).toBe(0.5);
    expect(sentryTracesRate({ NODE_ENV: 'production', SENTRY_TRACES_SAMPLE_RATE: 'abc' })).toBe(0.1);
  });
  it('profiles rate defaults to 0', () => {
    expect(sentryProfilesRate({})).toBe(0);
    expect(sentryProfilesRate({ SENTRY_PROFILES_SAMPLE_RATE: '0.2' })).toBe(0.2);
    expect(parseRate('2', 0.3)).toBe(0.3);
  });
  it('environment comes from APP_ENV, else derived', () => {
    expect(resolveAppEnvName({ NODE_ENV: 'production', APP_ENV: 'staging' })).toBe('staging');
    expect(resolveAppEnvName({ NODE_ENV: 'production' })).toBe('production');
  });
  it('release from RENDER_GIT_COMMIT or GIT_SHA', () => {
    expect(sentryRelease({})).toBeUndefined();
    expect(sentryRelease({ GIT_SHA: 'abc' })).toBe('abc');
    expect(sentryRelease({ RENDER_GIT_COMMIT: 'def', GIT_SHA: 'abc' })).toBe('def');
  });
  it('otel only enabled with an endpoint', () => {
    expect(otelEnabled({})).toBe(false);
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: ' ' })).toBe(false);
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' })).toBe(true);
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_SDK_DISABLED: 'true' })).toBe(false);
  });
});
