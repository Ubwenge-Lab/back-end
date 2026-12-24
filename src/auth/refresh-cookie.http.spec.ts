import {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { sign } from 'jsonwebtoken';
import request from 'supertest';
import { AuditService } from '../audit/audit.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { PrincipalValidator } from './principal-validator.service';
import { JwtRefreshStrategy } from './strategies/jwt-refresh.strategy';
import { buildCorsDelegate } from '../common/cors.config';

const WEB = 'https://app.example.org';
const REFRESH_SECRET = 'r'.repeat(40);

class FakeAccessGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    ctx.switchToHttp().getRequest().user = { sub: 'u1', sid: 's1' };
    return true;
  }
}

const refreshJwt = (extra: Record<string, unknown> = {}) =>
  sign({ sub: 'u1', tv: 1, sid: 's1', ...extra }, REFRESH_SECRET, {
    expiresIn: '7d',
  });

describe('refresh token cookie for web origins (additive)', () => {
  let app: INestApplication;
  const auth = {
    login: jest.fn(),
    refreshTokens: jest.fn(),
    logout: jest.fn().mockResolvedValue({ message: 'ok' }),
  };
  const prev = {
    f: process.env.FRONTEND_URL,
    w: process.env.WEB_COOKIE_ORIGINS,
  };

  beforeAll(async () => {
    process.env.FRONTEND_URL = `${WEB}, https://other.example.org`;
    delete process.env.WEB_COOKIE_ORIGINS;
    const mod = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [AuthController],
      providers: [
        JwtRefreshStrategy,
        { provide: AuthService, useValue: auth },
        {
          provide: AuditService,
          useValue: { log: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: ConfigService,
          useValue: {
            get: (k: string) =>
              k === 'JWT_REFRESH_SECRET' ? REFRESH_SECRET : undefined,
          },
        },
        {
          provide: PrincipalValidator,
          useValue: {
            validate: jest
              .fn()
              .mockResolvedValue({
                id: 'u1',
                email: 'u@x.rw',
                role: 'PATIENT',
                refreshToken: null,
              }),
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeAccessGuard)
      .compile();
    app = mod.createNestApplication();
    app.enableCors(buildCorsDelegate(process.env.FRONTEND_URL));
    await app.init();
  });
  afterAll(async () => {
    process.env.FRONTEND_URL = prev.f;
    if (prev.w !== undefined) process.env.WEB_COOKIE_ORIGINS = prev.w;
    await app.close();
  });
  beforeEach(() => {
    auth.login
      .mockReset()
      .mockResolvedValue({ accessToken: 'a.b.c', refreshToken: refreshJwt() });
    auth.refreshTokens
      .mockReset()
      .mockImplementation(async () => ({
        accessToken: 'a2',
        refreshToken: refreshJwt({ n: 2 }),
      }));
  });

  const http = () => request(app.getHttpServer());
  const cookies = (res: request.Response) =>
    ([] as string[]).concat((res.headers['set-cookie'] as any) ?? []);
  const login = (origin?: string) => {
    const r = http()
      .post('/auth/login')
      .send({ email: 'u@x.rw', password: 'x' });
    return origin ? r.set('Origin', origin) : r;
  };

  it('web origin: cookie is HttpOnly, Secure, SameSite=None, Path=/api/auth; body still has the refresh token', async () => {
    const res = await login(WEB).expect(200);
    expect(res.body.refreshToken).toBeDefined();
    const [c] = cookies(res);
    expect(c).toMatch(/^evuze_rt=/);
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/Secure/i);
    expect(c).toMatch(/SameSite=None/i);
    expect(c).toMatch(/Path=\/api\/auth/);
    expect(c).toMatch(/Max-Age=\d+|Expires=/i);
  });

  it('mobile (no Origin) and unlisted origins get no cookie and the same body', async () => {
    for (const origin of [
      undefined,
      'https://evil.example.net',
      'https://x-preview.vercel.app',
    ]) {
      const res = await login(origin).expect(200);
      expect(cookies(res)).toHaveLength(0);
      expect(res.body.refreshToken).toBeDefined();
      expect(res.body.accessToken).toBe('a.b.c');
    }
  });

  it('mobile refresh with the bearer token works exactly as before and sets no cookie', async () => {
    const t = refreshJwt();
    const res = await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${t}`)
      .expect(200);
    expect(auth.refreshTokens).toHaveBeenCalledWith('u1', t);
    expect(res.body.refreshToken).toBeDefined();
    expect(cookies(res)).toHaveLength(0);
  });

  it('web refresh with only the cookie works when origin and custom header are right, and rotates the cookie', async () => {
    const t = refreshJwt();
    const res = await http()
      .post('/auth/refresh')
      .set('Origin', WEB)
      .set('X-Evuze-Client', 'web')
      .set('Cookie', `evuze_rt=${t}`)
      .expect(200);
    expect(auth.refreshTokens).toHaveBeenCalledWith('u1', t);
    expect(cookies(res)[0]).toMatch(/^evuze_rt=/);
    expect(res.body.refreshToken).toBeDefined();
  });

  it.each([
    ['no custom header', { Origin: WEB }],
    ['wrong custom header value', { Origin: WEB, 'X-Evuze-Client': 'mobile' }],
    [
      'foreign origin',
      { Origin: 'https://evil.example.net', 'X-Evuze-Client': 'web' },
    ],
    [
      'vercel preview origin',
      { Origin: 'https://x-preview.vercel.app', 'X-Evuze-Client': 'web' },
    ],
    ['no Origin header', { 'X-Evuze-Client': 'web' }],
  ])('cookie refresh is refused: %s', async (_n, headers) => {
    const r = http()
      .post('/auth/refresh')
      .set('Cookie', `evuze_rt=${refreshJwt()}`);
    for (const [k, v] of Object.entries(headers)) r.set(k, v as string);
    await r.expect(401);
    expect(auth.refreshTokens).not.toHaveBeenCalled();
  });

  it('a cookie signed with another secret or a malformed cookie is refused', async () => {
    const bad = sign({ sub: 'u1' }, 'x'.repeat(40));
    for (const c of [`evuze_rt=${bad}`, 'evuze_rt=%E0%A4%A', 'other=1']) {
      await http()
        .post('/auth/refresh')
        .set('Origin', WEB)
        .set('X-Evuze-Client', 'web')
        .set('Cookie', c)
        .expect(401);
    }
  });

  it('with an Authorization header the cookie is ignored', async () => {
    const t = refreshJwt();
    await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${t}`)
      .set('Origin', WEB)
      .set('X-Evuze-Client', 'web')
      .set('Cookie', 'evuze_rt=garbage')
      .expect(200);
    expect(auth.refreshTokens).toHaveBeenCalledWith('u1', t);
  });

  it('logout clears the cookie for a web origin and leaves mobile alone', async () => {
    const web = await http()
      .post('/auth/logout')
      .set('Origin', WEB)
      .expect(200);
    const [c] = cookies(web);
    expect(c).toMatch(/^evuze_rt=;/);
    expect(c).toMatch(/Path=\/api\/auth/);
    expect(c).toMatch(/Expires=Thu, 01 Jan 1970/);
    const mobile = await http().post('/auth/logout').expect(200);
    expect(cookies(mobile)).toHaveLength(0);
  });

  describe('CORS credentials', () => {
    const preflight = (origin: string) =>
      http()
        .options('/auth/refresh')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'x-evuze-client,authorization');

    it('credentials only for the exact web origins; the custom header is allowed', async () => {
      const ok = await preflight(WEB);
      expect(ok.headers['access-control-allow-origin']).toBe(WEB);
      expect(ok.headers['access-control-allow-credentials']).toBe('true');
      expect(
        String(ok.headers['access-control-allow-headers']).toLowerCase(),
      ).toContain('x-evuze-client');
    });
    it('a vercel preview origin still gets CORS but never credentials', async () => {
      const res = await preflight('https://x-preview.vercel.app');
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://x-preview.vercel.app',
      );
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });
    it('an unknown origin gets nothing', async () => {
      const res = await preflight('https://evil.example.net');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});
