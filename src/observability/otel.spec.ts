import { isOtelRunning, startOtel } from './otel';

describe('startOtel', () => {
  it('starts nothing without OTEL_EXPORTER_OTLP_ENDPOINT', () => {
    expect(startOtel({} as NodeJS.ProcessEnv)).toBeNull();
    expect(startOtel({ OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic x' } as NodeJS.ProcessEnv)).toBeNull();
    expect(isOtelRunning()).toBe(false);
  });
  it('does not load the SDK modules when disabled', () => {
    const loaded = Object.keys(require.cache).filter((k) => k.includes('@opentelemetry/sdk-node'));
    expect(loaded).toEqual([]);
  });
});
