import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { redactString } from '../observability/redact';
import { reportSilentFailure } from '../observability/silent-failure';

const ERROR_MAX = 300;
const RETENTION_DAYS = 30;

interface JobRunSink {
  start(jobName: string): Promise<string | null>;
  finish(id: string | null, error?: unknown): Promise<void>;
}

let sink: JobRunSink | null = null;

function registerSink(s: JobRunSink) {
  sink = s;
}

/**
 * The one tiny helper the cron jobs use: put `@TrackJob('name')` directly above the method
 * (below @Cron / @SentryCron). It records start/finish/ok/error in `job_runs` and rethrows the
 * original error unchanged. Recording failures never affect the job. Without a registered
 * sink (unit tests, scripts) it is a plain pass-through.
 */
export function TrackJob(jobName: string): MethodDecorator {
  return (_target, _key, descriptor: PropertyDescriptor) => {
    const original = descriptor.value as (
      ...args: unknown[]
    ) => Promise<unknown>;
    descriptor.value = async function (this: unknown, ...args: unknown[]) {
      const active = sink;
      const id = active ? await active.start(jobName) : null;
      try {
        const result = await original.apply(this, args);
        await active?.finish(id);
        return result;
      } catch (err) {
        await active?.finish(id, err);
        // One report per failed run (not per item); the job still fails exactly as before.
        reportSilentFailure('job', jobName, err);
        throw err;
      }
    };
    return descriptor;
  };
}

export function truncateJobError(err: unknown): string {
  const raw =
    err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redactString(raw).slice(0, ERROR_MAX);
}

@Injectable()
export class JobRunService implements OnModuleInit, JobRunSink {
  private readonly logger = new Logger(JobRunService.name);

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    registerSink(this);
  }

  async start(jobName: string): Promise<string | null> {
    try {
      const row = await this.prisma.jobRun.create({
        data: { jobName },
        select: { id: true },
      });
      return row.id;
    } catch (e) {
      this.logger.warn(`job_runs start not recorded: ${(e as Error).name}`);
      reportSilentFailure('job', 'record-run', e);
      return null;
    }
  }

  async finish(id: string | null, error?: unknown): Promise<void> {
    if (!id) return;
    try {
      await this.prisma.jobRun.update({
        where: { id },
        data: {
          finishedAt: new Date(),
          ok: error === undefined,
          errorMessage: error === undefined ? null : truncateJobError(error),
        },
      });
      await this.trim();
    } catch (e) {
      this.logger.warn(`job_runs finish not recorded: ${(e as Error).name}`);
      reportSilentFailure('job', 'record-run', e);
    }
  }

  /** Retention: drop runs older than 30 days (index on startedAt). */
  async trim(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000);
    const r = await this.prisma.jobRun.deleteMany({
      where: { startedAt: { lt: cutoff } },
    });
    return r.count;
  }

  /** Latest run per job name (DISTINCT ON uses the (jobName, startedAt DESC) index). */
  async latestPerJob() {
    return this.prisma.$queryRaw<
      {
        jobName: string;
        startedAt: Date;
        finishedAt: Date | null;
        ok: boolean | null;
        errorMessage: string | null;
      }[]
    >`SELECT DISTINCT ON ("jobName") "jobName", "startedAt", "finishedAt", "ok", "errorMessage"
        FROM "job_runs" ORDER BY "jobName", "startedAt" DESC`;
  }
}
