import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  buildPushMessage,
  normalizeLocale,
  PushCopyParams,
} from '../notifications/push-copy';
import {
  appointmentInstant,
  formatKigali,
  storedShiftMs,
} from '../common/time/kigali';
import { reportSilentFailure } from '../observability/silent-failure';
import { checkTimeMode, timeGuardEnabled } from '../common/time/data-mode';

/** reminder_log.kind: 'H24' (1440 min), 'H1' (60 min), otherwise 'M<minutes>' (e.g. 'M10'). */
export type ReminderKind = string;

const MIN = 60_000;

/**
 * Tick-independent due rule (works for a 5-minute, hourly or any other schedule). For an appointment
 * that is still SCHEDULED and has not started, a lead L (minutes before the start) is eligible when
 *  - its boundary has been crossed: time to start <= L,
 *  - it is not stale: the boundary was crossed at most the grace period ago (so a 24 h reminder is
 *    not sent 6 hours before the start after an outage),
 *  - it was not already past when the appointment was booked (createdAt <= start - L).
 * Of the eligible leads only the smallest (most imminent) is sent on a run, so a late tick never
 * sends "tomorrow" and "in 1 hour" together. The reminder_log (appointment, user, kind) claim keeps
 * each one to a single send; larger leads that were skipped are simply never sent.
 */
export const DEFAULT_REMINDER_GRACE_MIN = 90;

/** `APPOINTMENT_REMINDER_GRACE_MIN`: how long after its boundary a lead may still be sent (default 90, at least 5). */
export function reminderGraceMs(
  raw: string | undefined = process.env.APPOINTMENT_REMINDER_GRACE_MIN,
): number {
  const n = Number(raw);
  const min =
    raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= 5
      ? Math.min(n, 1440)
      : DEFAULT_REMINDER_GRACE_MIN;
  return min * MIN;
}

export const DEFAULT_REMINDER_LEADS_MIN = [1440, 60, 10];

/** `APPOINTMENT_REMINDER_LEADS_MIN`, e.g. "1440,60,10": minutes before the start; invalid parts are ignored. */
export function parseReminderLeads(
  raw: string | undefined = process.env.APPOINTMENT_REMINDER_LEADS_MIN,
): number[] {
  if (!raw || !raw.trim()) return [...DEFAULT_REMINDER_LEADS_MIN];
  const leads = [
    ...new Set(
      raw
        .split(',')
        .map((p) => Number(p.trim()))
        .filter((n) => Number.isInteger(n) && n >= 2 && n <= 2880),
    ),
  ].sort((a, b) => b - a);
  return leads.length ? leads : [...DEFAULT_REMINDER_LEADS_MIN];
}

export function kindForLead(leadMin: number): ReminderKind {
  return leadMin === 1440 ? 'H24' : leadMin === 60 ? 'H1' : `M${leadMin}`;
}

export function leadOfKind(kind: ReminderKind): number {
  return kind === 'H24' ? 1440 : kind === 'H1' ? 60 : Number(kind.slice(1));
}

function openBeforeMin(env = process.env): number {
  const n = Number(env.TELEMEDICINE_OPEN_BEFORE_MIN);
  return env.TELEMEDICINE_OPEN_BEFORE_MIN !== undefined &&
    env.TELEMEDICINE_OPEN_BEFORE_MIN !== '' &&
    Number.isFinite(n) &&
    n >= 0
    ? n
    : 15;
}

const MAX_PER_KIND = 500;

/** Whole Kigali calendar days since the epoch (for today / tomorrow wording). */
function kigaliDay(d: Date): number {
  return Math.floor((d.getTime() + 2 * 3_600_000) / 86_400_000);
}

function variantFor(
  kind: ReminderKind,
  type: string | null | undefined,
  remainingMin: number,
): NonNullable<PushCopyParams['variant']> {
  if (kind === 'H24') return 'h24';
  const online = type === 'ONLINE';
  // A late 1 h reminder (e.g. an hourly tick caught it with 30 minutes left) must not say "in about 1 hour".
  if (kind === 'H1' && remainingMin > 45) return online ? 'h1_online' : 'h1';
  // The video room opens TELEMEDICINE_OPEN_BEFORE_MIN (default 15) minutes before the start.
  return online && remainingMin <= openBeforeMin() ? 'min_online' : 'min';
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

  /** Entry point of the cron job (and of the SYSTEM_ADMIN run endpoint). `now` is injectable for tests. */
  async run(now: Date = new Date()): Promise<RemindersRunResult> {
    // Guard: if APPOINTMENT_TIME_MODE and the recorded data state disagree (the 2 h switch is half done),
    // every reminder would be 2 h wrong. Send nothing and say so loudly; the next tick re-checks.
    if (timeGuardEnabled()) {
      const check = await checkTimeMode(this.prisma as any);
      if (check && !check.match) {
        this.logger.error(
          `Reminders skipped: APPOINTMENT_TIME_MODE=${check.envMode} but the data is ${check.dataMode} (see docs/TIMEZONE-SWITCH.md)`,
        );
        reportSilentFailure(
          'reminder',
          'time-mode-mismatch',
          'ReminderTimeModeMismatch',
        );
        return { considered: 0, sent: 0 };
      }
    }
    const due = await this.findDueAll(now);
    const byKind = new Map<ReminderKind, typeof due>();
    for (const d of due) {
      const list = byKind.get(d.kind) ?? [];
      list.push(d);
      byKind.set(d.kind, list);
    }
    const total = { considered: 0, sent: 0 };
    for (const [kind, items] of byKind) {
      const r = await this.sendKind(
        kind,
        items.map((i) => i.appt),
        now,
      );
      total.considered += r.considered;
      total.sent += r.sent;
    }
    return total;
  }

  /** SCHEDULED appointments with at least one eligible lead (see the rule above), with the lead chosen. */
  async findDueAll(now: Date) {
    const leads = parseReminderLeads();
    const grace = reminderGraceMs();
    // appointments.date may hold the Kigali wall clock labelled Z (see common/time/kigali.ts):
    // shift the real-instant window into the stored representation.
    const shift = storedShiftMs();
    const rows = await this.prisma.appointment.findMany({
      where: {
        status: 'SCHEDULED',
        date: {
          gt: new Date(now.getTime() + shift),
          lte: new Date(now.getTime() + Math.max(...leads) * MIN + shift),
        },
      },
      orderBy: { date: 'asc' },
      take: MAX_PER_KIND * leads.length,
      select: {
        id: true,
        date: true,
        type: true,
        createdAt: true,
        patient: { select: { userId: true } },
        doctor: { select: { userId: true } },
      },
    });
    const out: { kind: ReminderKind; appt: (typeof rows)[number] }[] = [];
    for (const appt of rows) {
      const start = appointmentInstant(appt.date).getTime();
      const remaining = start - now.getTime();
      if (remaining <= 0) continue; // already started: never remind
      let chosen: number | undefined;
      for (const lead of leads) {
        const leadMs = lead * MIN;
        if (remaining > leadMs) continue; // boundary not crossed yet
        if (leadMs - remaining > grace) continue; // crossed too long ago
        if (appt.createdAt.getTime() > start - leadMs) continue; // already past at booking
        if (chosen === undefined || lead < chosen) chosen = lead;
      }
      if (chosen !== undefined) out.push({ kind: kindForLead(chosen), appt });
    }
    return out;
  }

  /** The appointments whose chosen lead is `kind` right now. */
  async findDue(kind: ReminderKind, now: Date) {
    return (await this.findDueAll(now))
      .filter((d) => d.kind === kind)
      .map((d) => d.appt);
  }

  private async sendKind(
    kind: ReminderKind,
    due: Awaited<ReturnType<AppointmentRemindersService['findDue']>>,
    now: Date,
  ): Promise<RemindersRunResult> {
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
    let failed = 0;
    let claimLost = 0;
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

        const start = appointmentInstant(appt.date);
        const remainingMin = (start.getTime() - now.getTime()) / MIN;
        const lang = normalizeLocale(locale.get(userId));
        const params: PushCopyParams = {
          variant: variantFor(kind, appt.type, remainingMin),
          minutes: Math.min(
            leadOfKind(kind),
            Math.max(1, Math.ceil(remainingMin)),
          ),
          time: formatKigali(start, lang),
          day:
            kind === 'H24'
              ? kigaliDay(start) - kigaliDay(now) === 1
                ? 'tomorrow'
                : kigaliDay(start) === kigaliDay(now)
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
          failed++;
          await this.prisma.reminderLog
            .deleteMany({ where: { appointmentId: appt.id, userId, kind } })
            .catch(() => {
              claimLost++; // this reminder will not be retried
            });
        }
      }
    }
    if (considered > 0) {
      this.logger.log(`Reminders ${kind}: ${sent} sent of ${considered} due`);
    }
    // One report per kind per run with the counts (never one per appointment).
    if (failed > 0)
      reportSilentFailure('reminder', 'create-failed', 'ReminderNotCreated', {
        count: failed,
      });
    if (claimLost > 0)
      reportSilentFailure(
        'reminder',
        'claim-not-released',
        'ReminderClaimStuck',
        { count: claimLost },
      );
    return { considered, sent };
  }
}
