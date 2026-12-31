import { safeRequestLabel } from './safe-path';

describe('safeRequestLabel', () => {
  it('uses the route template, so ids and queries are not logged', () => {
    expect(
      safeRequestLabel({
        method: 'GET',
        url: '/patients/123?token=SECRET&nationalId=SECRET',
        baseUrl: '',
        route: { path: '/patients/:id' },
      }),
    ).toBe('GET /patients/:id');
  });

  it('includes the controller prefix when the router mounts under a baseUrl', () => {
    expect(
      safeRequestLabel({ method: 'POST', baseUrl: '/api', route: { path: '/auth/login' } }),
    ).toBe('POST /api/auth/login');
  });

  it('strips the query string and fragment when there is no matched route', () => {
    const label = safeRequestLabel({
      method: 'GET',
      originalUrl: '/unknown/path?code=SECRET&email=a@b.c#frag',
    });
    expect(label).toBe('GET /unknown/path');
    expect(label).not.toContain('SECRET');
  });

  it('never leaks a query string even for url-only requests', () => {
    expect(safeRequestLabel({ method: 'GET', url: '/x?otp=SECRET' })).not.toContain('SECRET');
  });

  it('degrades safely on an empty request', () => {
    expect(safeRequestLabel({})).toBe('UNKNOWN unmatched');
  });
});
