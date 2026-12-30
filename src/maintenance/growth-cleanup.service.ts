import { TrackJob } from '../system-admin/job-run';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { ScanStorageService } from '../scans/scan-storage.service';
import { purgeScanObjects, SCAN_PURGE_BATCH } from '../scans/scan-purge.util';
import { reportSilentFailure } from '../observability/silent-failure';

/** Soft-deleted scans younger than this are left to the request that deleted them. */
export const SCAN_PURGE_GRACE_MS = 10 * 60 * 1000;

export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Prunes tables that only grow:
 *  - order_idempotency_keys, appointment_idempotency_keys and scan_idempotency_keys
 *    older than 24h (the replay window of POST /orders, /appointments/book, /scans)
 *  - auth_sessions whose expiresAt is in the past
 *  - soft-deleted prescription_scans (account deletion or DELETE /scans/:id whose object
 *    removal failed): retries the object delete, then hard-deletes the row
 *
 * Safe with several API instances: each step is a single idempotent
 * deleteMany with a time predicate, so concurrent runs just delete disjoint or
 * already-deleted rows. Failures are caught and logged (counts only, never row
 * contents) so one failing step cannot stop the other or crash the scheduler.
 */
@Injectable()
export class GrowthCleanupService {
  private readonly logger = new Logger(GrowthCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly scanStorage: ScanStorageService,
  ) {}

  @Cron('30 3 * * *', { name: 'growth-table-cleanup' })
  @TrackJob('growth-table-cleanup')
  async handleCron(): Promise<void> {
    await this.run();
  }

  async run(now: Date = new Date()): Promise<{
    idempotencyKeys: number;
    expiredSessions: number;
  }> {
    let idempotencyKeys = 0;
    let expiredSessions = 0;
    let stepFailures = 0;
    let lastError: unknown;
    const cutoff = new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS);
    // One try/catch per table: a failing step never blocks the others.
    const steps: [string, () => Promise<{ count: number }>][] = [
      ['order_idempotency_keys', () => this.prisma.orderIdempotencyKey.deleteMany({ where: { createdAt: { lt: cutoff } } })],
      ['appointment_idempotency_keys', () => this.prisma.appointmentIdempotencyKey.deleteMany({ where: { createdAt: { lt: cutoff } } })],
      ['scan_idempotency_keys', () => this.prisma.scanIdempotencyKey.deleteMany({ where: { createdAt: { lt: cutoff } } })],
    ];
    for (const [table, del] of steps) {
      try {
        idempotencyKeys += (await del()).count;
      } catch (e) {
        this.logger.error(`${table} cleanup failed: ${(e as Error).name}`);
        stepFailures++;
        lastError = e;
      }
    }
    try {
      const r = await this.prisma.authSession.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      expiredSessions = r.count;
    } catch (e) {
      this.logger.error(`auth_sessions cleanup failed: ${(e as Error).name}`);
      stepFailures++;
      lastError = e;
    }
    try {
      if (this.scanStorage.isConfigured()) {
        const stale = await this.prisma.prescriptionScan.findMany({
          where: {
            deletedAt: { not: null, lt: new Date(now.getTime() - SCAN_PURGE_GRACE_MS) },
          },
          select: { id: true, objectKey: true },
          take: SCAN_PURGE_BATCH,
        });
        if (stale.length > 0) {
          const r = await purgeScanObjects(this.prisma, this.scanStorage, stale, this.logger);
          this.logger.log(`scan purge retry: ${r.removed} removed, ${r.failed} failed`);
        }
      }
    } catch (e) {
      this.logger.error(`scan purge retry failed: ${(e as Error).name}`);
      stepFailures++;
      lastError = e;
    }
    // One report per run with the number of failed steps (never one per table).
    if (stepFailures > 0) reportSilentFailure('job', 'growth-table-cleanup', lastError, { count: stepFailures });
    this.logger.log(
      `growth cleanup: deleted ${idempotencyKeys} idempotency keys, ${expiredSessions} expired sessions`,
    );
    return { idempotencyKeys, expiredSessions };
  }
}
