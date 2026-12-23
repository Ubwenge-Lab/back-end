import {
  scrubLocationQuery,
  scrubLocationUrl,
  scrubSpanLocation,
} from './location-scrub';
import { scrubEvent } from './sentry-scrub';

describe('location scrub', () => {
  it('redacts lat/lng values only', () => {
    expect(scrubLocationQuery('lat=-1.9441&lng=30.0619&status=APPROVED')).toBe(
      'lat=[REDACTED]&lng=[REDACTED]&status=APPROVED',
    );
    expect(scrubLocationQuery('?LAT=1&Longitude=2')).toBe(
      '?LAT=[REDACTED]&Longitude=[REDACTED]',
    );
    expect(scrubLocationQuery('%6Cat=1')).toBe('%6Cat=[REDACTED]');
    expect(
      scrubLocationUrl('/api/prescription-requests?lat=1.5&lng=2.5#x'),
    ).toBe('/api/prescription-requests?lat=[REDACTED]&lng=[REDACTED]#x');
    expect(scrubLocationUrl('/api/health')).toBe('/api/health');
  });

  it('overwrites the OTel span URL attributes', () => {
    const attrs: Record<string, string> = {};
    scrubSpanLocation(
      { setAttribute: (k, v) => void (attrs[k] = v) },
      {
        url: '/api/prescription-requests?lat=-1.9441&lng=30.0619',
        headers: { host: 'x.test' },
        socket: { encrypted: true },
      },
    );
    expect(JSON.stringify(attrs)).not.toMatch(/1\.9441|30\.0619/);
    expect(attrs['http.target']).toBe(
      '/api/prescription-requests?lat=[REDACTED]&lng=[REDACTED]',
    );
    expect(attrs['http.url']).toBe(
      'https://x.test/api/prescription-requests?lat=[REDACTED]&lng=[REDACTED]',
    );
  });

  it('leaves a request without a query alone', () => {
    const set = jest.fn();
    scrubSpanLocation({ setAttribute: set }, { url: '/api/x', headers: {} });
    expect(set).not.toHaveBeenCalled();
  });

  it('Sentry events never carry lat/lng', () => {
    const ev: any = {
      request: {
        url: 'https://api.test/api/prescription-requests?lat=-1.9441&lng=30.0619',
        query_string: 'lat=-1.9441&lng=30.0619',
      },
    };
    const out: any = scrubEvent(ev);
    expect(JSON.stringify(out)).not.toMatch(/1\.9441|30\.0619/);
  });
});
