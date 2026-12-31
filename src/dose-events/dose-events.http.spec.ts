jest.mock('uuid', () => ({ v4: () => 'test-correlation-id' }));
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DoseEventsController } from './dose-events.controller';
import { DoseEventsService } from './dose-events.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { GlobalExceptionFilter } from '../common/filters/global-exception.filter';

/** Test auth: token = "<userId>:<ROLE>". */
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [sub, role] = String(req.headers.authorization ?? '').split(':');
    if (!sub || !role) return false;
    req.user = { sub, role };
    return true;
  }
}

const RID = '3f0c6a52-6a1e-4c1f-9d5e-0a7b1d2c3e4f';

describe('dose events (HTTP)', () => {
  let app: INestApplication;
  let rows: any[];

  beforeEach(async () => {
    rows = [];
    let n = 0;
    const prisma: any = {
      doseEvent: {
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const k = where.userId_reminderId_scheduledAt;
          const hit = rows.find(
            (r) =>
              r.userId === k.userId &&
              r.reminderId === k.reminderId &&
              +r.scheduledAt === +k.scheduledAt,
          );
          if (hit) return Object.assign(hit, update);
          const row = { id: `id${++n}`, ...create };
          rows.push(row);
          return row;
        }),
        findMany: jest.fn(async ({ where, take }: any) =>
          rows.filter((r) => r.userId === where.userId).slice(0, take),
        ),
        count: jest.fn(
          async ({ where }: any) =>
            rows.filter((r) => r.userId === where.userId).length,
        ),
      },
    };
    const mod = await Test.createTestingModule({
      controllers: [DoseEventsController],
      providers: [
        { provide: DoseEventsService, useValue: new DoseEventsService(prisma) },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new GlobalExceptionFilter(
        { get: () => undefined } as any,
        {} as any,
        {} as any,
      ),
    );
    await app.init();
  });
  afterEach(async () => app?.close());
  const http = () => request(app.getHttpServer());
  const now = () => new Date().toISOString();

  it('patients only: other roles get 403', async () => {
    await http()
      .post('/dose-events')
      .set('Authorization', 'd1:DOCTOR')
      .send({ reminderId: RID, scheduledAt: now(), status: 'TAKEN' })
      .expect(403);
    await http()
      .get('/dose-events/summary')
      .set('Authorization', 'a1:SYSTEM_ADMIN')
      .expect(403);
  });

  it('records idempotently', async () => {
    const body = { reminderId: RID, scheduledAt: now(), status: 'TAKEN' };
    const a = await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send(body)
      .expect(200);
    const b = await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send(body)
      .expect(200);
    expect(b.body.id).toBe(a.body.id);
    expect(rows).toHaveLength(1);
  });

  it('rejects free text and unknown fields (no medicine names are accepted)', async () => {
    await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send({
        reminderId: RID,
        scheduledAt: now(),
        status: 'TAKEN',
        medicineName: 'Amoxicillin',
      })
      .expect(400);
    await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send({ reminderId: 'not-a-uuid', scheduledAt: now(), status: 'TAKEN' })
      .expect(400);
    await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send({ reminderId: RID, scheduledAt: now(), status: 'MAYBE' })
      .expect(400);
  });

  it('lists only your own rows and requires a bounded range', async () => {
    await http()
      .post('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .send({ reminderId: RID, scheduledAt: now(), status: 'TAKEN' })
      .expect(200);
    await http()
      .post('/dose-events')
      .set('Authorization', 'p2:PATIENT')
      .send({ reminderId: RID, scheduledAt: now(), status: 'SKIPPED' })
      .expect(200);
    const from = new Date(Date.now() - 86400_000).toISOString();
    const to = new Date(Date.now() + 86400_000).toISOString();
    const res = await http()
      .get('/dose-events')
      .query({ from, to })
      .set('Authorization', 'p1:PATIENT')
      .expect(200);
    expect(res.body).toHaveLength(1);
    expect(res.headers['x-total-count']).toBe('1');
    expect(res.headers['cache-control']).toContain('no-store');
    await http()
      .get('/dose-events')
      .set('Authorization', 'p1:PATIENT')
      .expect(400);
    await http()
      .get('/dose-events')
      .query({ from: '2026-01-01T00:00:00Z', to: '2026-12-31T00:00:00Z' })
      .set('Authorization', 'p1:PATIENT')
      .expect(400);
    await http()
      .get('/dose-events')
      .query({ from, to, limit: '0' })
      .set('Authorization', 'p1:PATIENT')
      .expect(400);
  });

  it('summary validates period and date', async () => {
    await http()
      .get('/dose-events/summary')
      .query({ period: 'month' })
      .set('Authorization', 'p1:PATIENT')
      .expect(400);
    await http()
      .get('/dose-events/summary')
      .query({ date: 'x' })
      .set('Authorization', 'p1:PATIENT')
      .expect(400);
    const ok = await http()
      .get('/dose-events/summary')
      .query({ period: 'week' })
      .set('Authorization', 'p1:PATIENT')
      .expect(200);
    expect(ok.body.days).toHaveLength(7);
  });
});
