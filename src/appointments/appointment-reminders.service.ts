import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { buildPushMessage, PushCopyParams } from '../notifications/push-copy';

export type ReminderKind = 'H24' | 'H1';

const MIN = 60_000;
/**
 * Due windows, as "time until the appointment starts". They are wider than the 5-minute job
 * period so one missed run (a deploy) does not lose a reminder; the reminder_log row makes each
 * one go out once whatever the window width.
 */
export const REMINDER_WINDOWS: Record<
  ReminderKind,
  { minMs: number; maxMs: number }
> = {
  H24: { minMs: 23 * 60 * MIN, maxMs: 24 * 60 * MIN + 5 * MIN },
  H1: { minMs: 45 * MIN, maxMs: 60 * MIN + 5 * MIN },
};
/** A 24 h reminder is pointless for something booked an hour ago. */
const H24_MIN_AGE_MS = 60 * MIN;
const MAX_PER_KIND = 500;

export function formatUtcTime(d: Date): string {
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} (UTC)`;
}

function utcDay(d: Date): number {
  return Math.floor(d.getTime() / 86_400_000);
}

export interface RemindersRunResult {
  considered: number;
  sent: number;
}

@Injectable()
export class AppointmentRemindersService {
  private readonly logger = new Logger(AppointmentRemindersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Entry point of the cron job. `now` is injectable for tests. */
  async run(now: Date = new Date()): Promise<RemindersRunResult> {
    const total = { considered: 0, sent: 0 };
    for (const kind of ['H24', 'H1'] as ReminderKind[]) {
      const r = await this.runKind(kind, now);
      total.considered += r.considered;
      total.sent += r.sent;
    }
    return total;
  }

  /** SCHEDULED appointments starting inside the window of `kind` (the status model has no CONFIRMED). */
  async findDue(kind: ReminderKind, now: Date) {
    const w = REMINDER_WINDOWS[kind];
    return this.prisma.appointment.findMany({
      where: {
        status: 'SCHEDULED',
        date: {
          gte: new Date(now.getTime() + w.minMs),
          lte: new Date(now.getTime() + w.maxMs),
        },
        ...(kind === 'H24'
          ? { createdAt: { lte: new Date(now.getTime() - H24_MIN_AGE_MS) } }
          : {}),
      },
      orderBy: { date: 'asc' },
      take: MAX_PER_KIND,
      select: {
        id: true,
        date: true,
        type: true,
        patient: { select: { userId: true } },
        doctor: { select: { userId: true } },
      },
    });
  }

  private async runKind(
    kind: ReminderKind,
    now: Date,
  ): Promise<RemindersRunResult> {
    const due = await this.findDue(kind, now);
    if (due.length === 0) return { considered: 0, sent: 0 };

    const userIds = [
      ...new Set(
        due
          .flatMap((a) => [a.patient?.userId, a.doctor?.userId])
          .filter(Boolean),
      ),
    ] as string[];
    const [users, prefs] = await Promise.all([
      this.prisma.user.findMany({
        where: { id: { in: userIds }, isActive: true },
        select: { id: true, locale: true },
      }),
      this.prisma.notificationPref.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, appointmentReminders: true },
      }),
    ]);
    const locale = new Map(users.map((u) => [u.id, u.locale]));
    const optedOut = new Set(
      prefs.filter((p) => !p.appointmentReminders).map((p) => p.userId),
    );

    let considered = 0;
    let sent = 0;
    for (const appt of due) {
      const recipients = [
        ...new Set([appt.patient?.userId, appt.doctor?.userId].filter(Boolean)),
      ] as string[];
      for (const userId of recipients) {
        if (!locale.has(userId)) continue; // inactive or gone
        considered++;
        // Claim first: the unique key lets exactly one run/instance win.
        const claim = await this.prisma.reminderLog.createMany({
          data: [{ appointmentId: appt.id, userId, kind }],
          skipDuplicates: true,
        });
        if (claim.count !== 1) continue;
        if (optedOut.has(userId)) continue; // claimed, deliberately silent

        const params: PushCopyParams = {
          variant:
            kind === 'H24'
              ? 'h24'
              : appt.type === 'ONLINE'
                ? 'h1_online'
                : 'h1',
          time: formatUtcTime(appt.date),
          day:
            kind === 'H24'
              ? utcDay(appt.date) - utcDay(now) === 1
                ? 'tomorrow'
                : utcDay(appt.date) === utcDay(now)
                  ? 'today'
                  : undefined
              : undefined,
        };
        const copy = buildPushMessage(
          'APPOINTMENT_REMINDER',
          locale.get(userId),
          params,
        )!;
        const created = await this.notifications.create({
          userId,
          type: 'APPOINTMENT_REMINDER',
          title: copy.title,
          message: copy.body,
          appointmentId: appt.id,
          pushParams: params,
        });
        if (created) {
          sent++;
        } else {
          // Creation failed: release the claim so the next run (still inside the window) retries.
          await this.prisma.reminderLog
            .deleteMany({ where: { appointmentId: appt.id, userId, kind } })
            .catch(() => undefined);
        }
      }
    }
    if (considered > 0) {
      this.logger.log(`Reminders ${kind}: ${sent} sent of ${considered} due`);
    }
    return { considered, sent };
  }
}
