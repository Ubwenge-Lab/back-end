import type { ErrorEvent } from '@sentry/core';
import { buildSentryOptions } from './sentry-options';
import { MessageRateLimiter, filterBreadcrumb, isNoiseEvent } from './sentry-noise';

const msg = (m: string): ErrorEvent => ({ type: undefined, message: m }) as ErrorEvent;
const exc = (m: string): ErrorEvent =>
  ({ type: undefined, exception: { values: [{ type: 'Error', value: m }] } }) as ErrorEvent;

describe('sentry noise filter', () => {
  it('recognises prisma:query and repeating key warnings', () => {
    expect(isNoiseEvent(msg('prisma:query SELECT 1'))).toBe(true);
    expect(isNoiseEvent(msg('GEMINI_API_KEY is not configured'))).toBe(true);
    expect(isNoiseEvent(msg('RESEND_API_KEY is not set'))).toBe(true);
    expect(isNoiseEvent(exc('prisma:query boom'))).toBe(true);
  });

  it('keeps real errors', () => {
    expect(isNoiseEvent(exc('Cannot read properties of undefined'))).toBe(false);
    expect(isNoiseEvent(msg('payment provider returned 502'))).toBe(false);
  });

  it('drops prisma:query breadcrumbs only', () => {
    expect(filterBreadcrumb({ message: 'prisma:query SELECT 1' })).toBeNull();
    expect(filterBreadcrumb({ message: 'GET /x' })).not.toBeNull();
  });

  it('rate-limits identical message-only events but never exceptions', () => {
    const l = new MessageRateLimiter(2, 60_000);
    expect([1, 2, 3, 4].map((i) => l.allow(msg(`Job 12${i} failed`), 0))).toEqual([true, true, false, false]);
    expect(l.allow(msg('Job 999 failed'), 61_000)).toBe(true);
    for (let i = 0; i < 20; i++) expect(l.allow(exc('same 5xx'), 0)).toBe(true);
  });

  it('wires into buildSentryOptions (beforeSend drops noise, ignoreErrors set)', () => {
    const o = buildSentryOptions({ SENTRY_DSN: 'http://public@localhost:9/1' })!;
    expect(o.ignoreErrors?.length).toBeGreaterThan(0);
    expect((o.beforeSend as any)(msg('prisma:query SELECT 1'), {})).toBeNull();
    const real = exc('real failure');
    expect((o.beforeSend as any)(real, {})).not.toBeNull();
    const o2 = buildSentryOptions({ SENTRY_DSN: 'http://public@localhost:9/1' })!;
    const results = [1, 2, 3, 4, 5].map(() => (o2.beforeSend as any)(msg('same console error'), {}));
    expect(results.filter(Boolean)).toHaveLength(3);
  });
});
