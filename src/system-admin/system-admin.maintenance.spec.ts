import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync, randomBytes } from 'crypto';
import request from 'supertest';
import { SystemAdminController } from './system-admin.controller';
import { SystemAdminService } from './system-admin.service';
import { SystemAdminMaintenanceService } from './system-admin.maintenance.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AppointmentRemindersCron } from '../appointments/appointment-reminders.cron';
import { PushService } from '../notifications/push.service';
import { AuditService } from '../audit/audit.service';
import { TrackJob, JobRunService, truncateJobError } from './job-run';

/** Test auth: "Authorization: <ROLE>"; missing header -> 401 like the real guard. */
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const role = String(req.headers.authorization ?? '');
    if (!role) return false;
    req.user = { sub: 'u1', role };
    return true;
  }
}

const ROUTES = [
  '/system-admin/health',
  '/system-admin/setup-check',
  '/system-admin/usage',
  '/system-admin/time-mode',
  '/system-admin/errors/lookup?requestId=abcdef123456',
];

describe('system-admin maintenance routes (HTTP)', () => {
  let app: INestApplication;
  const maint = {
    getHealth: jest.fn().mockResolvedValue({ ok: 1 }),
    getSetupCheck: jest.fn().mockReturnValue({ ok: 1 }),
    getUsage: jest.fn().mockResolvedValue({ ok: 1 }),
    getTimeMode: jest.fn().mockResolvedValue({ ok: 1 }),
    lookupRequest: jest.fn().mockResolvedValue({
      requestId: 'abcdef123456',
      sentryUrl: null,
      auditLogs: [],
    }),
  };
  const cron = {
    tracked: jest.fn().mockResolvedValue({ considered: 4, sent: 3 }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [SystemAdminController],
      providers: [
        { provide: SystemAdminService, useValue: {} },
        { provide: SystemAdminMaintenanceService, useValue: maint },
        { provide: AppointmentRemindersCron, useValue: cron },
        { provide: AuditService, useValue: audit },
        { provide: PushService, useValue: {} },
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
    await app.init();
  });
  afterAll(async () => app?.close());

  it.each(ROUTES)('%s is denied without a role check passing', async (url) => {
    for (const role of [
      'PATIENT',
      'PHARMACIST',
      'DOCTOR',
      'SUPER_ADMIN',
      'HOSPITAL',
      'PHARMACY',
    ]) {
      await request(app.getHttpServer())
        .get(url)
        .set('Authorization', role)
        .expect(403);
    }
    await request(app.getHttpServer()).get(url).expect(403); // guard rejects; real guard answers 401
  });

  it.each(ROUTES)('%s works for SYSTEM_ADMIN with no-store', async (url) => {
    const res = await request(app.getHttpServer())
      .get(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .expect(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it.each([
    '',
    'short',
    'has space in it!!',
    'x'.repeat(129),
    '<script>alert(1)</script>',
  ])('lookup rejects malformed requestId %p', async (id) => {
    await request(app.getHttpServer())
      .get('/system-admin/errors/lookup')
      .query(id ? { requestId: id } : {})
      .set('Authorization', 'SYSTEM_ADMIN')
      .expect(400);
  });
});

describe('SystemAdminMaintenanceService', () => {
  const svc = (prisma: any = {}) =>
    new SystemAdminMaintenanceService(
      prisma,
      { latestPerJob: jest.fn().mockResolvedValue([]) } as any,
      { getCronJobs: () => new Map() } as any,
    );

  it('setup-check reports push.configured without exposing the credential', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const sa = JSON.stringify({
      project_id: 'p-' + randomBytes(3).toString('hex'),
      client_email: `svc@p.example.test`,
      private_key: privateKey,
    });
    expect(svc().getSetupCheck({}).push).toEqual({
      configured: false,
      misconfigured: false,
      firebaseInit: 'skipped',
    });
    expect(
      svc().getSetupCheck({ FIREBASE_SERVICE_ACCOUNT_JSON: 'nope' }).push,
    ).toEqual({
      configured: false,
      misconfigured: true,
      firebaseInit: 'skipped',
    });
    const on = svc().getSetupCheck({ FIREBASE_SERVICE_ACCOUNT_JSON: sa });
    expect(on.push).toMatchObject({
      configured: true,
      misconfigured: false,
      projectId: JSON.parse(sa).project_id,
    });
    expect(JSON.stringify(on)).not.toContain('PRIVATE KEY');
    const b64 = svc().getSetupCheck({
      FIREBASE_SERVICE_ACCOUNT_B64: Buffer.from(sa).toString('base64'),
    });
    expect(b64.push.configured).toBe(true);
  });

  it('setup-check reports onlinePaymentsEnabled (default false)', () => {
    expect(svc().getSetupCheck({}).flags.onlinePaymentsEnabled).toBe(false);
    expect(
      svc().getSetupCheck({ ONLINE_PAYMENTS_ENABLED: 'true' }).flags
        .onlinePaymentsEnabled,
    ).toBe(true);
  });

  it('setup-check reports gameDayEnabled only outside production', () => {
    expect(svc().getSetupCheck({}).flags.gameDayEnabled).toBe(false);
    expect(
      svc().getSetupCheck({ GAME_DAY_ENABLED: 'true', APP_ENV: 'staging' })
        .flags.gameDayEnabled,
    ).toBe(true);
    expect(
      svc().getSetupCheck({ GAME_DAY_ENABLED: 'true', APP_ENV: 'production' })
        .flags.gameDayEnabled,
    ).toBe(false);
  });

  it('setup-check returns only booleans/non-secret flags and no secret values', () => {
    const env = {
      DATABASE_URL: 'postgres://u:pw-DB-VALUE@h/db',
      JWT_SECRET: 'A'.repeat(20) + 'jwt-real-value-xyz-123456',
      JWT_REFRESH_SECRET: 'B'.repeat(20) + 'refresh-real-value-789012',
      RESEND_API_KEY: 'resend-VALUE',
      SENTRY_DSN: 'https://k@o.ingest.sentry.io/1',
      R2_ACCESS_KEY_ID: 'r2id',
      R2_SECRET_ACCESS_KEY: 'r2sec',
      R2_BUCKET: 'b',
      R2_ACCOUNT_ID: 'acc',
      ENFORCE_VERIFICATION_DOCS: 'true',
      GEMINI_API_KEY: 'gem-VALUE',
      APP_ENV: 'staging',
    };
    const out = svc().getSetupCheck(env);
    const json = JSON.stringify(out);
    for (const v of Object.values(env))
      if (v.length > 6 && !['staging', 'true'].includes(v))
        expect(json).not.toContain(v);
    expect(out).toMatchObject({
      database: true,
      redis: false,
      documentStorage: true,
      emailProvider: true,
      sentry: true,
      otlp: false,
      jwt: { accessSecretOk: true, refreshSecretOk: true, secretsDiffer: true },
      flags: {
        appEnv: 'staging',
        enforceVerificationDocs: true,
        aiPrescriptionReading: false,
        geminiConfigured: true,
      },
    });
  });

  it('flags placeholder JWT secrets', () => {
    const out = svc().getSetupCheck({
      JWT_SECRET: 'changeme-changeme-changeme-changeme',
      JWT_REFRESH_SECRET: 'x',
    });
    expect(out.jwt.accessSecretOk).toBe(false);
    expect(out.jwt.refreshSecretOk).toBe(false);
  });

  it('lookup builds a Sentry URL only when the org slug is set; audit select is minimal', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'a',
        createdAt: new Date(0),
        action: 'X',
        outcome: 'SUCCESS',
        actorRole: 'R',
        targetType: null,
        targetId: null,
      },
    ]);
    const s = svc({ auditLog: { findMany } });
    const none = await s.lookupRequest('abcdef123456', {});
    expect(none.sentryUrl).toBeNull();
    const withOrg = await s.lookupRequest('abcdef123456', {
      SENTRY_ORG_SLUG: 'my-org',
      SENTRY_PROJECT_SLUG: 'api',
    });
    expect(withOrg.sentryUrl).toContain('/organizations/my-org/issues/?query=');
    expect(decodeURIComponent(withOrg.sentryUrl!)).toContain(
      'requestId:abcdef123456 project:api',
    );
    const select = findMany.mock.calls[0][0].select;
    for (const k of ['actorEmail', 'ip', 'userAgent', 'metadata'])
      expect(select).not.toHaveProperty(k);
    expect(withOrg.auditLogs[0].createdAt).toBe('1970-01-01T00:00:00.000Z');
  });

  it('lookup adds Grafana deep links only when configured, never secrets', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const s = svc({ auditLog: { findMany } });
    const none = await s.lookupRequest('abcdef123456', {});
    expect(none.grafanaLogsUrl).toBeNull();
    expect(none.grafanaTraceUrl).toBeNull();
    const withEnv = await s.lookupRequest('abcdef123456', {
      GRAFANA_URL: 'https://example.grafana.net/',
      GRAFANA_LOKI_UID: 'loki1',
      GRAFANA_TEMPO_UID: 'tempo1',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic SHOULD_NOT_APPEAR',
    });
    expect(withEnv.grafanaLogsUrl).toContain(
      'https://example.grafana.net/explore?',
    );
    expect(withEnv.grafanaTraceUrl).toContain('/explore?');
    expect(JSON.stringify(withEnv)).not.toContain('SHOULD_NOT_APPEAR');
  });

  it('usage uses aggregate counts only', async () => {
    const g = (rows: any[]) => jest.fn().mockResolvedValue(rows);
    const prisma: any = {
      user: { groupBy: g([{ role: 'PATIENT', _count: { _all: 3 } }]) },
      pharmacy: { groupBy: g([{ status: 'APPROVED', _count: { _all: 1 } }]) },
      hospital: { groupBy: g([]) },
      branch: { groupBy: g([{ branchStatus: 'ACTIVE', _count: { _all: 2 } }]) },
      order: {
        count: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(5),
      },
      appointment: {
        count: jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(6),
      },
      verificationDocument: { count: jest.fn().mockResolvedValue(4) },
    };
    const out = await svc(prisma).getUsage(new Date('2026-12-26T00:00:00Z'));
    expect(out.usersByRole).toEqual({ PATIENT: 3 });
    expect(out.branchesByStatus).toEqual({ ACTIVE: 2 });
    expect(out.orders).toEqual({ last7Days: 1, last30Days: 5 });
    expect(out.appointments).toEqual({ last7Days: 2, last30Days: 6 });
    expect(out.verificationDocumentsPendingReview).toBe(4);
  });
});

describe('TrackJob', () => {
  class J {
    constructor(private readonly fail = false) {}
    @TrackJob('j')
    async run() {
      if (this.fail) throw new Error('boom ' + 'x'.repeat(1000));
      return 42;
    }
  }
  const mk = () => {
    const prisma: any = {
      jobRun: {
        create: jest.fn().mockResolvedValue({ id: 'r1' }),
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const s = new JobRunService(prisma);
    s.onModuleInit();
    return { prisma };
  };

  it('records ok and returns the original result', async () => {
    const { prisma } = mk();
    expect(await new J().run()).toBe(42);
    expect(prisma.jobRun.update.mock.calls[0][0].data).toMatchObject({
      ok: true,
      errorMessage: null,
    });
    expect(prisma.jobRun.deleteMany).toHaveBeenCalled(); // retention trim
  });

  it('records failure with truncated message and rethrows', async () => {
    const { prisma } = mk();
    await expect(new J(true).run()).rejects.toThrow(/boom/);
    const data = prisma.jobRun.update.mock.calls[0][0].data;
    expect(data.ok).toBe(false);
    expect(data.errorMessage.length).toBeLessThanOrEqual(300);
  });

  it('a failing recorder never breaks the job', async () => {
    const { prisma } = mk();
    prisma.jobRun.create.mockRejectedValue(new Error('db down'));
    expect(await new J().run()).toBe(42);
  });

  it('truncateJobError caps length', () => {
    expect(truncateJobError(new Error('y'.repeat(900))).length).toBe(300);
  });
});

describe('POST /system-admin/jobs/appointment-reminders/run', () => {
  let app: INestApplication;
  const cron = {
    tracked: jest.fn().mockResolvedValue({ considered: 4, sent: 3 }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [SystemAdminController],
      providers: [
        { provide: SystemAdminService, useValue: {} },
        { provide: SystemAdminMaintenanceService, useValue: {} },
        { provide: AppointmentRemindersCron, useValue: cron },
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
    cron.tracked.mockClear();
    audit.log.mockClear();
  });
  const url = '/system-admin/jobs/appointment-reminders/run';

  it('401 without a token, 403 for every other role (SUPER_ADMIN included): the job never runs', async () => {
    await request(app.getHttpServer()).post(url).expect(403); // FakeJwtGuard denies (no header)
    for (const role of [
      'SUPER_ADMIN',
      'HOSPITAL_ADMIN',
      'DOCTOR',
      'PATIENT',
      'PHARMACIST',
    ]) {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', role)
        .expect(403);
    }
    expect(cron.tracked).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('SYSTEM_ADMIN runs it: counts only, no-store, audited once per call', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .expect(200);
    expect(res.body).toEqual({
      job: 'appointment-reminders',
      considered: 4,
      sent: 3,
    });
    expect(res.headers['cache-control']).toContain('no-store');
    expect(cron.tracked).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'u1',
        action: 'JOB_RUN_TRIGGERED',
        targetType: 'JOB',
        targetId: 'appointment-reminders',
        metadata: { considered: 4, sent: 3 },
      }),
    );
  });
});

describe('POST /system-admin/push/test', () => {
  let app: INestApplication;
  const diagnosis = {
    configured: true,
    misconfigured: false,
    firebaseInit: 'ok',
    devices: { active: 1, revoked: 0 },
    prefs: {
      pushEnabled: true,
      appointmentReminders: true,
      medicationReminders: true,
      quietHoursActiveNow: false,
    },
    send: {
      attempted: true,
      sent: 0,
      failed: 1,
      errorCodes: ['messaging/mismatched-credential'],
    },
    hint: 'x',
  };
  const push = {
    diagnose: jest.fn().mockResolvedValue({ userId: 'target-1', diagnosis }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [SystemAdminController],
      providers: [
        { provide: SystemAdminService, useValue: {} },
        { provide: SystemAdminMaintenanceService, useValue: {} },
        { provide: AppointmentRemindersCron, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: PushService, useValue: push },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  });
  afterAll(async () => app?.close());
  beforeEach(() => {
    push.diagnose.mockClear();
    audit.log.mockClear();
  });
  const url = '/system-admin/push/test';

  it('403 for every non-SYSTEM_ADMIN role: nothing runs, nothing audited', async () => {
    for (const role of [
      'SUPER_ADMIN',
      'HOSPITAL_ADMIN',
      'DOCTOR',
      'PATIENT',
      'PHARMACIST',
    ]) {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', role)
        .send({ email: 'a@b.co' })
        .expect(403);
    }
    expect(push.diagnose).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('rejects a bad body', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .send({ email: 'nope' })
      .expect(400);
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .send({ email: 'a@b.co', send: 'yes' })
      .expect(400);
  });

  it('SYSTEM_ADMIN: diagnosis only by default, no-store, audited PUSH_TEST without the e-mail', async () => {
    const res = await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .send({ email: 'a@b.co' })
      .expect(200);
    expect(res.body).toEqual(diagnosis);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(push.diagnose).toHaveBeenCalledWith('a@b.co', { send: false });
    expect(audit.log).toHaveBeenCalledTimes(1);
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toMatchObject({
      actorId: 'u1',
      action: 'PUSH_TEST',
      targetType: 'USER',
      targetId: 'target-1',
    });
    expect(JSON.stringify(entry)).not.toContain('a@b.co');
  });

  it('send: true is passed through', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'SYSTEM_ADMIN')
      .send({ email: 'a@b.co', send: true })
      .expect(200);
    expect(push.diagnose).toHaveBeenCalledWith('a@b.co', { send: true });
    expect(audit.log.mock.calls[0][0].metadata.send).toBe(true);
  });
});
