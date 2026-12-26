import 'reflect-metadata';
import { INestApplication, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import request from 'supertest';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AuditService } from '../audit/audit.service';
import { gameDayEnabled, gameDayRequested } from './game-day.config';
import { GameDayController } from './game-day.controller';
import { GameDayEnabledGuard } from './game-day.guard';
import { clampBurst, clampSlowMs, GameDayService } from './game-day.service';

describe('game-day config', () => {
  it('needs GAME_DAY_ENABLED=true', () => {
    expect(gameDayEnabled({})).toBe(false);
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'false', APP_ENV: 'staging' })).toBe(false);
    expect(gameDayRequested({ GAME_DAY_ENABLED: ' TRUE ' })).toBe(true);
  });
  it('is never enabled in production, however production is spelled', () => {
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', APP_ENV: 'production' })).toBe(false);
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', NODE_ENV: 'production' })).toBe(false);
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', APP_ENV: 'prod' })).toBe(false);
  });
  it('is on in staging (NODE_ENV=production, APP_ENV=staging), development and test', () => {
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', NODE_ENV: 'production', APP_ENV: 'staging' })).toBe(true);
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', NODE_ENV: 'development' })).toBe(true);
    expect(gameDayEnabled({ GAME_DAY_ENABLED: 'true', APP_ENV: 'test' })).toBe(true);
  });
});

describe('clamps', () => {
  it('slow delay is 0..5000, default 2000', () => {
    expect(clampSlowMs(undefined)).toBe(2000);
    expect(clampSlowMs('999999')).toBe(5000);
    expect(clampSlowMs('-5')).toBe(0);
    expect(clampSlowMs('abc')).toBe(2000);
    expect(clampSlowMs('750.9')).toBe(750);
  });
  it('burst is 1..30, default 10', () => {
    expect(clampBurst(undefined)).toBe(10);
    expect(clampBurst('500')).toBe(30);
    expect(clampBurst('0')).toBe(1);
  });
});

describe('GameDayEnabledGuard', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it('404s unless enabled', () => {
    delete process.env.GAME_DAY_ENABLED;
    expect(() => new GameDayEnabledGuard().canActivate()).toThrow(NotFoundException);
    process.env.GAME_DAY_ENABLED = 'true';
    process.env.APP_ENV = 'production';
    expect(() => new GameDayEnabledGuard().canActivate()).toThrow(NotFoundException);
    process.env.APP_ENV = 'staging';
    expect(new GameDayEnabledGuard().canActivate()).toBe(true);
  });
});

describe('GameDayController metadata', () => {
  it('is SYSTEM_ADMIN only behind login, roles and the enabled guard', () => {
    expect(Reflect.getMetadata(ROLES_KEY, GameDayController)).toEqual(['SYSTEM_ADMIN']);
    const guards = Reflect.getMetadata(GUARDS_METADATA, GameDayController) as unknown[];
    expect(guards).toEqual([GameDayEnabledGuard, JwtAuthGuard, RolesGuard]);
  });
});

describe('GameDayController over HTTP', () => {
  let app: INestApplication;
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = {
    sleep: jest.fn().mockResolvedValue(undefined),
    boom: jest.fn(() => {
      throw new Error('GAMEDAY test error: boom');
    }),
    writeLogLines: jest.fn(),
    failingJob: jest.fn().mockRejectedValue(new Error('GAMEDAY test job failure')),
    okJob: jest.fn().mockResolvedValue(undefined),
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [GameDayController],
      providers: [
        { provide: GameDayService, useValue: svc },
        { provide: AuditService, useValue: audit },
      ],
    })
      .overrideGuard(GameDayEnabledGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = { sub: 'admin-id', role: 'SYSTEM_ADMIN' };
          req.correlationId = 'req-test-12345678';
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => jest.clearAllMocks());

  it('whoami-trace returns the correlation id and writes an audit row', async () => {
    const res = await request(app.getHttpServer()).get('/system-admin/game-day/whoami-trace').expect(200);
    expect(res.body).toMatchObject({ gameDay: true, scenario: 'whoami-trace', correlationId: 'req-test-12345678' });
    expect(res.body.note).toMatch(/^GAMEDAY/);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'GAMEDAY_TEST', targetId: 'whoami-trace', actorId: 'admin-id' }));
  });

  it('slow clamps to 5000 ms and returns what it did', async () => {
    const res = await request(app.getHttpServer()).post('/system-admin/game-day/slow?ms=999999').expect(200);
    expect(svc.sleep).toHaveBeenCalledWith(5000);
    expect(res.body.delayedMs).toBe(5000);
  });

  it('error-500 audits first and then fails with a 500', async () => {
    await request(app.getHttpServer()).post('/system-admin/game-day/error-500').expect(500);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'error-500' }));
    expect(svc.boom).toHaveBeenCalled();
  });

  it('handled-500 answers 500 with the correlation id and no exception', async () => {
    const res = await request(app.getHttpServer()).post('/system-admin/game-day/handled-500').expect(500);
    expect(res.body).toMatchObject({ statusCode: 500, correlationId: 'req-test-12345678' });
    expect(res.body.message).toMatch(/^GAMEDAY/);
  });

  it('log-line writes lines and job-failure reports the recorded error without failing', async () => {
    await request(app.getHttpServer()).post('/system-admin/game-day/log-line').expect(200);
    expect(svc.writeLogLines).toHaveBeenCalled();
    const res = await request(app.getHttpServer()).post('/system-admin/game-day/job-failure').expect(200);
    expect(res.body.recordedError).toMatch(/GAMEDAY/);
    await request(app.getHttpServer()).post('/system-admin/game-day/job-recover').expect(200);
    expect(svc.okJob).toHaveBeenCalled();
  });

  it('burst-5xx calls itself and gets real handled 500 answers', async () => {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const res = await fetch(`${url}/system-admin/game-day/burst-5xx?count=3`, {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ requested: 3, handled500: 3, failedToSend: 0 });
  });

  it('burst-5xx without an Authorization header sends nothing and says so', async () => {
    const res = await request(app.getHttpServer()).post('/system-admin/game-day/burst-5xx?count=3').expect(200);
    expect(res.body).toMatchObject({ requested: 3, handled500: 0, failedToSend: 3 });
  });
});

describe('GameDayService', () => {
  it('boom throws a plain Error tagged GAMEDAY (not an HttpException)', () => {
    expect(() => new GameDayService().boom()).toThrow(/^GAMEDAY test error/);
  });
});
