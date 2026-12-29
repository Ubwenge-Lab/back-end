import { BadRequestException, CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';
import { PushService } from '../notifications/push.service';
import { toAuditLogView, redactMetadata } from './audit-view';
import { SystemAdminController } from '../system-admin/system-admin.controller';
import { SystemAdminService } from '../system-admin/system-admin.service';
import { SystemAdminMaintenanceService } from '../system-admin/system-admin.maintenance.service';
import { AppointmentRemindersCron } from '../appointments/appointment-reminders.cron';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';

class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const role = String(req.headers.authorization ?? '');
    if (!role) return false;
    req.user = { sub: 'u1', role };
    return true;
  }
}

const row = (i: number, extra: any = {}) => ({
  id: `id-${String(i).padStart(3, '0')}`,
  actorId: 'actor-1',
  actorRole: 'DOCTOR',
  actorEmail: 'someone@example.test',
  targetId: 't1',
  targetType: 'APPOINTMENT',
  action: 'APPOINTMENT_BOOKED',
  outcome: 'SUCCESS',
  ip: '203.0.113.9',
  userAgent: 'UA/1.0',
  correlationId: 'corr-1',
  metadata: { provider: 'jaas' },
  createdAt: new Date(`2026-12-2${i % 9}T10:00:00.000Z`),
  ...extra,
});

describe('audit log view', () => {
  it('drops e-mail, IP and user agent and redacts metadata', () => {
    const v: any = toAuditLogView(
      row(1, {
        metadata: {
          password: 'hunter2',
          nested: { phone: '+250788000000', note: 'Bearer abc.def.ghi', ok: 'fine' },
          list: [{ token: 'x' }],
        },
      }) as any,
    );
    expect(v).not.toHaveProperty('actorEmail');
    expect(v).not.toHaveProperty('ip');
    expect(v).not.toHaveProperty('userAgent');
    expect(v).toMatchObject({ id: 'id-001', entity: 'APPOINTMENT', actorId: 'actor-1', createdAt: '2026-12-21T10:00:00.000Z' });
    const m = JSON.stringify(v.metadata);
    expect(m).not.toContain('hunter2');
    expect(m).not.toContain('+250788000000');
    expect(m).not.toContain('abc.def.ghi');
    expect(v.metadata.nested.ok).toBe('fine');
    expect(redactMetadata(null)).toBeNull();
  });
});

describe('AuditService.listPage', () => {
  const make = (rows: any[], total = 250) => {
    const prisma: any = {
      auditLog: {
        findMany: jest.fn(async () => rows),
        count: jest.fn(async () => total),
      },
    };
    return { svc: new AuditService(prisma, {} as any), prisma };
  };

  it('builds the filter, pages with take+1 and a cursor, and returns the next cursor', async () => {
    const rows = [row(1), row(2), row(3)];
    const { svc, prisma } = make(rows);
    const page = await svc.listPage(
      { action: 'A', actorId: 'actor-1', entity: 'APPOINTMENT', from: '2026-12-01', to: '2026-12-02' },
      { take: 2, cursor: 'id-000' },
    );
    const arg = prisma.auditLog.findMany.mock.calls[0][0];
    expect(arg.where).toMatchObject({ action: 'A', actorId: 'actor-1', targetType: 'APPOINTMENT' });
    // date-only bounds are whole Kigali days (UTC+2)
    expect(arg.where.createdAt.gte.toISOString()).toBe('2026-11-30T22:00:00.000Z');
    expect(arg.where.createdAt.lte.toISOString()).toBe('2026-12-02T21:59:59.999Z');
    expect(arg.take).toBe(3);
    expect(arg.cursor).toEqual({ id: 'id-000' });
    expect(arg.skip).toBe(1);
    expect(arg.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe('id-002');
    expect(page.total).toBe(250);
    expect(page.items[0]).not.toHaveProperty('ip');
  });

  it('last page has no next cursor; bad dates and inverted ranges are 400', async () => {
    const { svc } = make([row(1)], 1);
    expect((await svc.listPage({}, { take: 100 })).nextCursor).toBeNull();
    await expect(svc.listPage({ from: 'nonsense' }, { take: 10 })).rejects.toThrow(BadRequestException);
    await expect(svc.listPage({ from: '2026-12-05', to: '2026-12-01' }, { take: 10 })).rejects.toThrow(BadRequestException);
  });
});

describe('audit routes: role matrix (HTTP)', () => {
  let app: INestApplication;
  const audit = {
    listPage: jest.fn(),
    findMany: jest.fn(),
    log: jest.fn(),
  };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [SystemAdminController, AuditController],
      providers: [
        { provide: SystemAdminService, useValue: {} },
        { provide: SystemAdminMaintenanceService, useValue: {} },
        { provide: AppointmentRemindersCron, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: PushService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => app?.close());
  beforeEach(() => {
    audit.listPage.mockReset().mockResolvedValue({ items: [{ id: 'id-1' }], total: 7, nextCursor: 'id-1' });
    audit.findMany.mockReset().mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 });
  });
  const OTHERS = ['SUPER_ADMIN', 'HOSPITAL_ADMIN', 'DOCTOR', 'PATIENT', 'PHARMACIST', 'RECEPTIONIST'];

  it('GET /system-admin/audit-logs: SYSTEM_ADMIN only (SUPER_ADMIN and everyone else get 403, no token 403/401)', async () => {
    await request(app.getHttpServer()).get('/system-admin/audit-logs').expect(403);
    for (const role of OTHERS) {
      await request(app.getHttpServer()).get('/system-admin/audit-logs').set('Authorization', role).expect(403);
    }
    expect(audit.listPage).not.toHaveBeenCalled();
    const res = await request(app.getHttpServer()).get('/system-admin/audit-logs').set('Authorization', 'SYSTEM_ADMIN').expect(200);
    expect(res.body).toEqual([{ id: 'id-1' }]);
    expect(res.headers['x-total-count']).toBe('7');
    expect(res.headers['x-next-cursor']).toBe('id-1');
    expect(res.headers['cache-control']).toContain('no-store');
  });

  it('bounded: default 100, max 200, bad limit 400; filters are passed through', async () => {
    const get = (q: string) => request(app.getHttpServer()).get(`/system-admin/audit-logs${q}`).set('Authorization', 'SYSTEM_ADMIN');
    await get('').expect(200);
    expect(audit.listPage.mock.calls[0][1]).toEqual({ take: 100, cursor: undefined });
    await get('?limit=5000').expect(200);
    expect(audit.listPage.mock.calls[1][1].take).toBe(200);
    await get('?limit=0').expect(400);
    await get('?limit=abc').expect(400);
    await get('?action=X&actorId=a1&entity=User&from=2026-12-01&to=2026-12-02&cursor=c1').expect(200);
    expect(audit.listPage.mock.calls[2][0]).toEqual({ action: 'X', actorId: 'a1', entity: 'User', from: '2026-12-01', to: '2026-12-02' });
    expect(audit.listPage.mock.calls[2][1].cursor).toBe('c1');
    await get(`?action=${'x'.repeat(101)}`).expect(400);
  });

  it('old GET /audit/logs: still SUPER_ADMIN + SYSTEM_ADMIN for one release, marked deprecated; others 403', async () => {
    for (const role of ['SUPER_ADMIN', 'SYSTEM_ADMIN']) {
      const res = await request(app.getHttpServer()).get('/audit/logs').set('Authorization', role).expect(200);
      expect(res.headers['deprecation']).toBe('true');
      expect(res.headers['link']).toContain('/system-admin/audit-logs');
    }
    for (const role of OTHERS.filter((r) => r !== 'SUPER_ADMIN')) {
      await request(app.getHttpServer()).get('/audit/logs').set('Authorization', role).expect(403);
    }
  });
});
