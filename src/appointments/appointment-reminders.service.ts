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

/** reminder_log.kind: 'H24' (1440 min), 'H1' (60 min), otherwise 'M<minutes>' (e.g. 'M10'). */
export type ReminderKind = string;

const MIN = 60_000;
/**
 * Due windows, as "time until the appointment starts". The 24 h and 1 h windows are wider than the
 * 5-minute job period so one missed run (a deploy) does not lose a reminder. Other leads (the 10
 * minute one) use a window of lead-6 .. lead+1 minutes: wider than the tick, tight enough that the
 * text ("starts in 10 minutes") stays true. The reminder_log row makes each one go out once.
 */
export const REMINDER_WINDOWS: Record<
  string,
  { minMs: number; maxMs: number }
> = {
  H24: { minMs: 23 * 60 * MIN, maxMs: 24 * 60 * MIN + 5 * MIN },
  H1: { minMs: 45 * MIN, maxMs: 60 * MIN + 5 * MIN },
  M10: { minMs: 4 * MIN, maxMs: 11 * MIN },
};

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

export function windowForKind(kind: ReminderKind): {
  minMs: number;
  maxMs: number;
} {
  const known = REMINDER_WINDOWS[kind];
  if (known) return known;
  const lead = leadOfKind(kind);
  return {
    minMs: Math.max(1, lead - 6) * MIN,
    maxMs: (lead + 1) * MIN,
  };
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

/** A 24 h (or longer) reminder is pointless for something booked an hour ago. */
const H24_MIN_AGE_MS = 60 * MIN;
const MAX_PER_KIND = 500;

/** Whole Kigali calendar days since the epoch (for today / tomorrow wording). */
function kigaliDay(d: Date): number {
  return Math.floor((d.getTime() + 2 * 3_600_000) / 86_400_000);
}

function variantFor(
  kind: ReminderKind,
  type: string | null | undefined,
): NonNullable<PushCopyParams['variant']> {
  if (kind === 'H24') return 'h24';
  const online = type === 'ONLINE';
  if (kind === 'H1') return online ? 'h1_online' : 'h1';
  // The video room opens TELEMEDICINE_OPEN_BEFORE_MIN (default 15) minutes before the start.
  return online && leadOfKind(kind) <= openBeforeMin() ? 'min_online' : 'min';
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
    for (const lead of parseReminderLeads()) {
      const r = await this.runKind(kindForLead(lead), now);
      total.considered += r.considered;
      total.sent += r.sent;
    }
    return total;
  }

  /** SCHEDULED appointments starting inside the window of `kind` (the status model has no CONFIRMED). */
  async findDue(kind: ReminderKind, now: Date) {
    const w = windowForKind(kind);
    // appointments.date may hold the Kigali wall clock labelled Z (see common/time/kigali.ts):
    // shift the real-instant window into the stored representation.
    const shift = storedShiftMs();
    return this.prisma.appointment.findMany({
      where: {
        status: 'SCHEDULED',
        date: {
          gte: new Date(now.getTime() + w.minMs + shift),
          lte: new Date(now.getTime() + w.maxMs + shift),
        },
        ...(leadOfKind(kind) >= 120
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

        const start = appointmentInstant(appt.date);
        const lang = normalizeLocale(locale.get(userId));
        const params: PushCopyParams = {
          variant: variantFor(kind, appt.type),
          minutes: leadOfKind(kind),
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
