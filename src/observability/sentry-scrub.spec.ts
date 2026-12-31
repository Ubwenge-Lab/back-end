import { BadRequestException, ForbiddenException, HttpException, InternalServerErrorException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { hashUserId } from './sentry-context-hash';
import { scrubEvent, isExpectedClientError } from './sentry-scrub';
import { REDACTED } from './redact';

const ev = (extra: any = {}) => ({ type: undefined, ...extra }) as any;

describe('scrubEvent: 4xx drop', () => {
  it.each([
    ['400', new BadRequestException()],
    ['401', new UnauthorizedException()],
    ['403', new ForbiddenException()],
    ['404', new NotFoundException()],
    ['429', new HttpException('Too Many', 429)],
  ])('drops %s HttpExceptions', (_n, err) => {
    expect(scrubEvent(ev(), { originalException: err })).toBeNull();
  });

  it('keeps 5xx and unexpected errors', () => {
    expect(scrubEvent(ev(), { originalException: new InternalServerErrorException() })).not.toBeNull();
    expect(scrubEvent(ev(), { originalException: new HttpException('bad gw', 502) })).not.toBeNull();
    expect(scrubEvent(ev(), { originalException: new TypeError('boom') })).not.toBeNull();
    expect(scrubEvent(ev(), {})).not.toBeNull();
  });

  it('isExpectedClientError handles plain objects with status', () => {
    expect(isExpectedClientError({ status: 404 })).toBe(true);
    expect(isExpectedClientError({ status: 500 })).toBe(false);
    expect(isExpectedClientError(new Error('x'))).toBe(false);
  });
});

describe('scrubEvent: scrubbing', () => {
  it('redacts auth headers and cookies', () => {
    const out = scrubEvent(
      ev({ request: { url: 'https://x/api/orders', headers: { Authorization: 'Bearer t', cookie: 'sid=1', 'x-ok': '1' }, cookies: { sid: '1' } } }),
      { originalException: new Error('x') },
    ) as any;
    expect(out.request.headers.Authorization).toBe(REDACTED);
    expect(out.request.headers.cookie).toBe(REDACTED);
    expect(out.request.headers['x-ok']).toBe('1');
    expect(out.request.cookies).toEqual({});
  });

  it('drops request bodies for /auth/* paths', () => {
    const out = scrubEvent(
      ev({ request: { url: 'https://x/api/auth/login', data: { email: 'a@b.rw', password: 'hunter2' }, query_string: 'otp=1' } }),
    ) as any;
    expect(out.request.data).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(out.request.query_string).toBe(REDACTED);
  });

  it('redacts sensitive fields in other bodies, extras, breadcrumbs', () => {
    const out = scrubEvent(
      ev({
        request: { url: 'https://x/api/orders', data: { note: 'hi', token: 't', secret: 's', code: 'c', refreshToken: 'r', accessToken: 'a', otp: 'o', password: 'p' } },
        extra: { deep: { Password: 'p2' } },
        breadcrumbs: [{ message: 'm', data: { authorization: 'Bearer q' } }],
        user: { id: 'u1', email: 'a@b.rw', ip_address: '1.2.3.4' },
      }),
    ) as any;
    expect(out.request.data).toEqual({ note: 'hi', token: REDACTED, secret: REDACTED, code: REDACTED, refreshToken: REDACTED, accessToken: REDACTED, otp: REDACTED, password: REDACTED });
    expect(out.extra.deep.Password).toBe(REDACTED);
    expect(out.breadcrumbs[0].data.authorization).toBe(REDACTED);
    expect(out.user).toEqual({ id: hashUserId('u1') });
    expect(JSON.stringify(out.user)).not.toContain('u1"');
  });
});
