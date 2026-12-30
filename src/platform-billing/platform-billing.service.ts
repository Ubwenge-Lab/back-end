import { TrackJob } from '../system-admin/job-run';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';

const PLATFORM_SUBSCRIPTION_FEE = 50;

import { SentryCron } from '@sentry/nestjs';
import { reportSilentFailure } from '../observability/silent-failure';

@Injectable()
export class PlatformBillingService {
  private readonly logger = new Logger(PlatformBillingService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Runs on the 1st of every month at 00:00 UTC — ~30-day interval
  @SentryCron('platform-monthly-subscription', {
    schedule: { type: 'crontab', value: '0 0 1 * *' }
  })
  @Cron('0 0 1 * *', { name: 'platform-monthly-subscription' })
  @TrackJob('platform-monthly-subscription')
  async runMonthlySubscriptionBilling(): Promise<void> {
    this.logger.log('Starting monthly platform subscription billing run');

    const hospitals = await this.prisma.hospital.findMany({
      where: { status: 'APPROVED' },
      select: { id: true },
    });

    let processed = 0;
    let failed = 0;
    let lastError: unknown;

    for (const hospital of hospitals) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.hospital.update({
            where: { id: hospital.id },
            data: {
              platformBalance: { decrement: PLATFORM_SUBSCRIPTION_FEE },
            },
          });

          await tx.platformSubscriptionCharge.create({
            data: {
              hospitalId: hospital.id,
              amount: PLATFORM_SUBSCRIPTION_FEE,
              description: 'Monthly platform subscription fee ($50)',
            },
          });
        });
        processed++;
      } catch (err: unknown) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `Failed to bill hospital ${hospital.id}: ${message}`,
        );
        lastError = err;
      }
    }
    // One report per run with the failure count (never one per hospital).
    if (failed > 0) reportSilentFailure('job', 'platform-monthly-subscription', lastError, { count: failed });

    this.logger.log(
      `Monthly billing complete — processed: ${processed}, failed: ${failed}`,
    );
  }

  async getSubscriptionCharges(hospitalId: string) {
    return this.prisma.platformSubscriptionCharge.findMany({
      where: { hospitalId },
      orderBy: { chargedAt: 'desc' },
    });
  }
}
