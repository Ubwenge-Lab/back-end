import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Prunes tables that only grow:
 *  - order_idempotency_keys older than 24h (the replay window of POST /orders)
 *  - auth_sessions whose expiresAt is in the past
 *
 * Safe with several API instances: each step is a single idempotent
 * deleteMany with a time predicate, so concurrent runs just delete disjoint or
 * already-deleted rows. Failures are caught and logged (counts only, never row
 * contents) so one failing step cannot stop the other or crash the scheduler.
 */
@Injectable()
export class GrowthCleanupService {
  private readonly logger = new Logger(GrowthCleanupService.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('30 3 * * *', { name: 'growth-table-cleanup' })
  async handleCron(): Promise<void> {
    await this.run();
  }

  async run(now: Date = new Date()): Promise<{
    idempotencyKeys: number;
    expiredSessions: number;
  }> {
    let idempotencyKeys = 0;
    let expiredSessions = 0;
    try {
      const r = await this.prisma.orderIdempotencyKey.deleteMany({
        where: { createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS) } },
      });
      idempotencyKeys = r.count;
    } catch (e) {
      this.logger.error(`order_idempotency_keys cleanup failed: ${(e as Error).name}`);
    }
    try {
      const r = await this.prisma.authSession.deleteMany({
        where: { expiresAt: { lt: now } },
      });
      expiredSessions = r.count;
    } catch (e) {
      this.logger.error(`auth_sessions cleanup failed: ${(e as Error).name}`);
    }
    this.logger.log(
      `growth cleanup: deleted ${idempotencyKeys} idempotency keys, ${expiredSessions} expired sessions`,
    );
    return { idempotencyKeys, expiredSessions };
  }
}
