import { TrackJob } from '../system-admin/job-run';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SentryCron } from '@sentry/nestjs';
import { VerificationReviewService } from './verification-review.service';
import { reportSilentFailure } from '../observability/silent-failure';

@Injectable()
export class VerificationExpiryCron {
  private readonly logger = new Logger(VerificationExpiryCron.name);

  constructor(private readonly review: VerificationReviewService) {}

  @SentryCron('verification-expiry-job', {
    schedule: { type: 'crontab', value: '30 2 * * *' },
  })
  @Cron('30 2 * * *', { name: 'verification-expiry-job' }) // daily 02:30; idempotent
  @TrackJob('verification-expiry-job')
  async handleCron() {
    try {
      await this.review.sweepExpired();
    } catch (e) {
      this.logger.error(`Verification expiry sweep failed: ${(e as Error).name}`);
      reportSilentFailure('job', 'verification-expiry-job', e);
    }
  }
}
