import { gameDayEnabled } from '../game-day/game-day.config';
import { Injectable, Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { JobRunService } from './job-run';
import { looksLikePlaceholder, resolveAppEnv } from '../config/env.validation';
import { REQUEST_ID_PATTERN } from '../observability/request-id';
import { buildGrafanaLinks } from '../observability/grafana-links';
import { enforceVerificationDocs } from '../verification/verification.config';
import {
  isPushConfigured,
  isPushMisconfigured,
  loadServiceAccount,
} from '../notifications/push-config';
import { pushRuntimeState } from '../notifications/push-diagnosis';
import { onlinePaymentsEnabled } from '../payments/online-payments';
import { checkTimeMode } from '../common/time/data-mode';
import {
  appointmentTimeFields,
  appointmentTimeMode,
  legacyDateFieldOn,
  zBookingIsInstant,
} from '../common/time/kigali';

type Env = Record<string, string | undefined>;

export { REQUEST_ID_PATTERN };

const DAY_MS = 86_400_000;

const set = (env: Env, key: string) => !!env[key]?.trim();

/** Read-only operational views for SYSTEM_ADMIN. Never returns secrets, only flags/counts. */
@Injectable()
export class SystemAdminMaintenanceService {
  private readonly logger = new Logger(SystemAdminMaintenanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobRuns: JobRunService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  private async pingDatabase() {
    const t0 = process.hrtime.bigint();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        ok: true,
        latencyMs: Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10,
      };
    } catch {
      return { ok: false, latencyMs: null as number | null };
    }
  }

  private async pingRedis(
    env: Env,
  ): Promise<'ok' | 'unreachable' | 'not configured'> {
    const url = env.REDIS_URL?.trim();
    if (!url) return 'not configured';
    const client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      connectTimeout: 1500,
      commandTimeout: 1000,
      retryStrategy: () => null,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      return (await client.ping()) === 'PONG' ? 'ok' : 'unreachable';
    } catch {
      return 'unreachable';
    } finally {
      client.disconnect();
    }
  }

  private async migrations() {
    try {
      const rows = await this.prisma.$queryRaw<
        { applied: bigint; latest: string | null }[]
      >`
        SELECT COUNT(*)::bigint AS applied, MAX(migration_name) AS latest
          FROM "_prisma_migrations"
         WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
      return {
        applied: Number(rows[0]?.applied ?? 0),
        latest: rows[0]?.latest ?? null,
      };
    } catch {
      return { applied: null as number | null, latest: null as string | null };
    }
  }

  private nextRuns(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    try {
      for (const [name, job] of this.scheduler.getCronJobs()) {
        try {
          const next: unknown = job.nextDate();
          const d =
            next && typeof (next as any).toJSDate === 'function'
              ? (next as any).toJSDate()
              : new Date(next as any);
          out[name] = Number.isNaN(d.getTime()) ? null : d.toISOString();
        } catch {
          out[name] = null;
        }
      }
    } catch {
      /* scheduler unavailable */
    }
    return out;
  }

  async getHealth(env: Env = process.env) {
    const [db, redis, migrations, latest] = await Promise.all([
      this.pingDatabase(),
      this.pingRedis(env),
      this.migrations(),
      this.jobRuns
        .latestPerJob()
        .catch(() => [] as Awaited<ReturnType<JobRunService['latestPerJob']>>),
    ]);
    const next = this.nextRuns();
    const byName = new Map(latest.map((r) => [r.jobName, r]));
    const names = [...new Set([...Object.keys(next), ...byName.keys()])].sort();
    return {
      api: {
        version: env.RENDER_GIT_COMMIT?.trim() || env.GIT_SHA?.trim() || null,
        appEnv: resolveAppEnv(env),
        uptimeSeconds: Math.round(process.uptime()),
      },
      database: db,
      redis,
      migrations,
      jobs: names.map((jobName) => {
        const r = byName.get(jobName);
        return {
          jobName,
          lastRun: r
            ? {
                startedAt: r.startedAt.toISOString(),
                finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
                ok: r.ok,
                errorMessage: r.errorMessage,
              }
            : null,
          nextRunAt: next[jobName] ?? null,
        };
      }),
    };
  }

  /**
   * Read-only check for the time-zone switch (docs/TIMEZONE-SWITCH.md): the mode of this deployment, the data
   * state recorded by the re-date script, whether they agree, the compatibility switches, and the next three
   * upcoming appointments as times only (no ids, names or contacts).
   */
  async getTimeMode(env: Env = process.env) {
    const check = await checkTimeMode(this.prisma as any, env);
    const mode = appointmentTimeMode(env);
    const now = new Date();
    const shift = mode === 'WALL_AS_UTC' ? 2 * 3_600_000 : 0;
    const rows = await this.prisma.appointment.findMany({
      where: {
        status: 'SCHEDULED',
        date: { gt: new Date(now.getTime() + shift) },
      },
      orderBy: { date: 'asc' },
      take: 3,
      select: { date: true },
    });
    return {
      envMode: mode,
      dataMode: check?.dataMode ?? null,
      markerPresent: check?.markerPresent ?? false,
      match: check ? check.match : null,
      verdict: !check
        ? 'unknown: the marker table is missing (run prisma migrate deploy)'
        : check.match
          ? 'ok: the deployment mode matches the data'
          : 'MISMATCH: reminders are paused and times will be 2 h off until the mode and the data agree',
      compatibility: {
        legacyDateField: legacyDateFieldOn(env),
        zBookingAsInstant: zBookingIsInstant(env),
      },
      nextAppointments: rows.map((r) => {
        const f = appointmentTimeFields(r.date, env);
        return {
          storedDate: r.date.toISOString(),
          startsAt: f.startsAt,
          localDate: f.localDate,
          localTime: f.localTime,
        };
      }),
    };
  }

  /** Booleans and non-secret flags only. Values of secrets are never read into the response. */
  getSetupCheck(env: Env = process.env) {
    const jwtOk = (key: string) => {
      const v = env[key]?.trim();
      return !!v && v.length >= 32 && !looksLikePlaceholder(v);
    };
    const either = (a: string, b: string) => set(env, a) || set(env, b);
    const r2 =
      either('DOCUMENT_R2_ACCESS_KEY_ID', 'R2_ACCESS_KEY_ID') &&
      either('DOCUMENT_R2_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY') &&
      (set(env, 'DOCUMENT_R2_BUCKET') || set(env, 'R2_BUCKET')) &&
      (set(env, 'DOCUMENT_R2_ACCOUNT_ID') ||
        set(env, 'DOCUMENT_R2_ENDPOINT') ||
        set(env, 'R2_ACCOUNT_ID') ||
        set(env, 'R2_ENDPOINT'));
    return {
      database: set(env, 'DATABASE_URL'),
      redis: set(env, 'REDIS_URL'),
      documentStorage: r2,
      emailProvider: set(env, 'RESEND_API_KEY'),
      sentry: set(env, 'SENTRY_DSN'),
      otlp:
        set(env, 'OTEL_EXPORTER_OTLP_ENDPOINT') &&
        env.OTEL_SDK_DISABLED !== 'true',
      videoProvider: (() => {
        const requested = (env.VIDEO_PROVIDER ?? 'jitsi-public')
          .trim()
          .toLowerCase();
        const configured =
          requested === 'jaas'
            ? set(env, 'JAAS_APP_ID') &&
              set(env, 'JAAS_KEY_ID') &&
              set(env, 'JAAS_PRIVATE_KEY')
            : true;
        return { name: requested, configured };
      })(),
      // Cached state only: reading the setup check never initialises Firebase.
      push: (() => {
        const configured = isPushConfigured(env);
        const projectId = configured
          ? loadServiceAccount(env)?.project_id
          : undefined;
        return {
          configured,
          misconfigured: isPushMisconfigured(env),
          firebaseInit: configured
            ? pushRuntimeState.firebaseInit
            : ('skipped' as const),
          ...(projectId ? { projectId } : {}),
        };
      })(),
      jwt: {
        accessSecretOk: jwtOk('JWT_SECRET'),
        refreshSecretOk: jwtOk('JWT_REFRESH_SECRET'),
        secretsDiffer:
          !!env.JWT_SECRET && env.JWT_SECRET !== env.JWT_REFRESH_SECRET,
      },
      flags: {
        appEnv: resolveAppEnv(env),
        enforceVerificationDocs: enforceVerificationDocs(env),
        aiPrescriptionReading:
          env.AI_PRESCRIPTION_READING?.trim().toLowerCase() === 'true',
        geminiConfigured: set(env, 'GEMINI_API_KEY'),
        // Training failure triggers are on (staging only). Turn off after the exercise.
        gameDayEnabled: gameDayEnabled(env),
        // Online payments (MoMo/Airtel/card) are off unless ONLINE_PAYMENTS_ENABLED=true. Cash always works.
        onlinePaymentsEnabled: onlinePaymentsEnabled(env),
      },
    };
  }

  async getUsage(now = new Date()) {
    const d7 = new Date(now.getTime() - 7 * DAY_MS);
    const d30 = new Date(now.getTime() - 30 * DAY_MS);
    const group = <T extends string>(
      rows: { _count: { _all: number } }[],
      key: string,
    ) =>
      Object.fromEntries(
        rows.map((r: any) => [String(r[key]), r._count._all]),
      ) as Record<T, number>;
    const [users, pharmacies, hospitals, branches, o7, o30, a7, a30, docs] =
      await Promise.all([
        this.prisma.user.groupBy({ by: ['role'], _count: { _all: true } }),
        this.prisma.pharmacy.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        this.prisma.hospital.groupBy({
          by: ['status'],
          _count: { _all: true },
        }),
        this.prisma.branch.groupBy({
          by: ['branchStatus'],
          _count: { _all: true },
        }),
        this.prisma.order.count({ where: { createdAt: { gte: d7 } } }),
        this.prisma.order.count({ where: { createdAt: { gte: d30 } } }),
        this.prisma.appointment.count({ where: { createdAt: { gte: d7 } } }),
        this.prisma.appointment.count({ where: { createdAt: { gte: d30 } } }),
        this.prisma.verificationDocument.count({
          where: { status: 'PENDING_REVIEW' },
        }),
      ]);
    return {
      generatedAt: now.toISOString(),
      usersByRole: group(users as any, 'role'),
      pharmaciesByStatus: group(pharmacies as any, 'status'),
      hospitalsByStatus: group(hospitals as any, 'status'),
      branchesByStatus: group(branches as any, 'branchStatus'),
      orders: { last7Days: o7, last30Days: o30 },
      appointments: { last7Days: a7, last30Days: a30 },
      verificationDocumentsPendingReview: docs,
    };
  }

  async lookupRequest(requestId: string, env: Env = process.env) {
    const org = env.SENTRY_ORG_SLUG?.trim();
    const project = env.SENTRY_PROJECT_SLUG?.trim();
    const query = `requestId:${requestId}${project ? ` project:${project}` : ''}`;
    const sentryUrl = org
      ? `https://sentry.io/organizations/${encodeURIComponent(org)}/issues/?query=${encodeURIComponent(query)}`
      : null;
    const rows = await this.prisma.auditLog.findMany({
      where: { correlationId: requestId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true,
        createdAt: true,
        action: true,
        outcome: true,
        actorRole: true,
        targetType: true,
        targetId: true,
      },
    });
    return {
      requestId,
      sentryUrl,
      ...buildGrafanaLinks(requestId, undefined, env),
      auditLogs: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}
