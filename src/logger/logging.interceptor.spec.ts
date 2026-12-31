import { ExecutionContext, Logger } from '@nestjs/common';
import { of, throwError, lastValueFrom } from 'rxjs';
import { LoggingInterceptor } from './logging.interceptor';

const SECRETS = {
  password: 'SECRET-PASSWORD-1',
  code: 'SECRET-OTP-424242',
  token: 'SECRET-TOKEN-abc',
  nationalId: 'SECRET-NID-1199080012345678',
  diagnosis: 'SECRET-DIAGNOSIS-hiv-positive',
  nested: { prescription: 'data:image/png;base64,SECRET-RX' },
};

function ctx(req: any, res: any): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as any;
}

describe('LoggingInterceptor (no sensitive data in logs)', () => {
  let lines: string[];
  const req = () => ({
    method: 'POST',
    originalUrl: '/patients/SECRET-NID-URL?nid=SECRET-QUERY',
    baseUrl: '/patients',
    route: { path: '/:id/records' },
    correlationId: 'corr-1',
    body: SECRETS,
    headers: { authorization: 'Bearer SECRET-BEARER' },
    user: { sub: 'user-9', role: 'DOCTOR', hospitalId: 'hosp-3' },
  });

  beforeEach(() => {
    lines = [];
    const sink = (m: any, ...rest: any[]) =>
      lines.push([m, ...rest].map((x) => String(x)).join(' '));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(sink);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(sink);
  });
  afterEach(() => jest.restoreAllMocks());

  const expectClean = () => {
    const out = lines.join('\n');
    expect(out).not.toMatch(/SECRET/);
    expect(out).not.toContain('body=');
  };

  it('never logs body/query/headers on success, logs only allowlisted fields', async () => {
    await lastValueFrom(
      new LoggingInterceptor().intercept(ctx(req(), { statusCode: 201 }), {
        handle: () => of('ok'),
      }),
    );
    expectClean();
    const out = lines.join('\n');
    for (const f of [
      'corr-1',
      'POST',
      '/patients/:id/records',
      'status=201',
      'durationMs=',
      'user=user-9',
      'role=DOCTOR',
      'tenant=hosp-3',
    ]) {
      expect(out).toContain(f);
    }
  });

  it('never logs body or error message on failure', async () => {
    const err: any = new Error('boom SECRET-ERR-MESSAGE nid SECRET-NID');
    err.status = 400;
    await expect(
      lastValueFrom(
        new LoggingInterceptor().intercept(ctx(req(), { statusCode: 200 }), {
          handle: () => throwError(() => err),
        }),
      ),
    ).rejects.toBe(err);
    expectClean();
    expect(lines.join('\n')).toContain('status=400');
  });
});
