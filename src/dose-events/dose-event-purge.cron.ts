import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SentryCron } from '@sentry/nestjs';
import { PrismaService } from '../prisma/prisma.service';
import { TrackJob } from '../system-admin/job-run';
import { reportSilentFailure } from '../observability/silent-failure';
import { isMissingTable } from './dose-events.service';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DOSE_EVENT_RETENTION_DEFAULT_DAYS = 365;
export const DOSE_EVENT_RETENTION_MIN_DAYS = 30;
export const DOSE_EVENT_PURGE_BATCH = 1000;
/** Upper bound of batches per run (1000 x 200 = 200k rows); the next daily run continues. */
export const DOSE_EVENT_PURGE_MAX_BATCHES = 200;

export const DOSE_EVENT_PURGE_CRON =
  process.env.DOSE_EVENT_PURGE_CRON?.trim() || '30 3 * * *';

export function doseEventPurgeEnabled(env = process.env): boolean {
  return env.DOSE_EVENT_PURGE_ENABLED?.trim().toLowerCase() !== 'false';
}

/** Invalid or below-minimum values fall back to the default (never a dangerously short window). */
export function doseEventRetentionDays(env = process.env): number {
  const raw = env.DOSE_EVENT_RETENTION_DAYS?.trim();
  if (!raw) return DOSE_EVENT_RETENTION_DEFAULT_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < DOSE_EVENT_RETENTION_MIN_DAYS) {
    return DOSE_EVENT_RETENTION_DEFAULT_DAYS;
  }
  return n;
}

/**
 * Daily purge of dose events whose scheduled time is older than the retention window
 * (default 365 days). Deletes in bounded batches so a big table never holds a long lock.
 * Idempotent, so safe with several API instances (concurrent runs delete disjoint or
 * already-deleted rows). Never throws; logs only the deleted count.
 */
@Injectable()
export class DoseEventPurgeCron {
  private readonly logger = new Logger(DoseEventPurgeCron.name);

  constructor(private readonly prisma: PrismaService) {}

  @SentryCron('dose-event-purge', {
    schedule: { type: 'crontab', value: DOSE_EVENT_PURGE_CRON },
  })
  @Cron(DOSE_EVENT_PURGE_CRON, { name: 'dose-event-purge' })
  async handleCron(): Promise<void> {
    // Disabled = no database access at all.
    if (!doseEventPurgeEnabled()) return;
    try {
      await this.tracked();
    } catch {
      /* already logged and recorded in job_runs */
    }
  }

  @TrackJob('dose-event-purge')
  async tracked(): Promise<{ deleted: number }> {
    return this.run();
  }

  async run(now: Date = new Date()): Promise<{ deleted: number }> {
    const cutoff = new Date(now.getTime() - doseEventRetentionDays() * DAY_MS);
    let deleted = 0;
    try {
      for (let i = 0; i < DOSE_EVENT_PURGE_MAX_BATCHES; i++) {
        const rows = await this.prisma.doseEvent.findMany({
          where: { scheduledAt: { lt: cutoff } },
          select: { id: true },
          take: DOSE_EVENT_PURGE_BATCH,
        });
        if (rows.length === 0) break;
        const r = await this.prisma.doseEvent.deleteMany({
          where: { id: { in: rows.map((x) => x.id) } },
        });
        deleted += r.count;
        if (rows.length < DOSE_EVENT_PURGE_BATCH) break;
      }
    } catch (e) {
      if (isMissingTable(e)) {
        this.logger.warn('dose_events table is missing (migration not applied); purge skipped');
        return { deleted: 0 };
      }
      this.logger.error(`dose event purge failed: ${(e as Error).name}`);
      reportSilentFailure('job', 'dose-event-purge', e);
    }
    this.logger.log(`dose event purge: deleted ${deleted} rows`);
    return { deleted };
  }
}
