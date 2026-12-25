import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SentryCron } from '@sentry/nestjs';
import { TrackJob } from '../system-admin/job-run';
import { AppointmentRemindersService } from './appointment-reminders.service';

/** Default every 5 minutes; override with APPOINTMENT_REMINDERS_CRON (e.g. a sparser schedule). */
export const REMINDERS_CRON =
  process.env.APPOINTMENT_REMINDERS_CRON?.trim() || '*/5 * * * *';

export function remindersEnabled(env = process.env): boolean {
  return env.APPOINTMENT_REMINDERS_ENABLED?.trim().toLowerCase() !== 'false';
}

@Injectable()
export class AppointmentRemindersCron {
  private readonly logger = new Logger(AppointmentRemindersCron.name);

  constructor(private readonly reminders: AppointmentRemindersService) {}

  @SentryCron('appointment-reminders', {
    schedule: { type: 'crontab', value: REMINDERS_CRON },
  })
  @Cron(REMINDERS_CRON, { name: 'appointment-reminders' })
  async handleCron() {
    // Disabled = no database access at all (not even the job_runs row).
    if (!remindersEnabled()) return;
    try {
      await this.tracked();
    } catch {
      /* already logged and recorded in job_runs */
    }
  }

  @TrackJob('appointment-reminders')
  async tracked() {
    try {
      return await this.reminders.run();
    } catch (e) {
      this.logger.error(`Appointment reminders failed: ${(e as Error).name}`);
      throw e;
    }
  }
}
