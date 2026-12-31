/**
 * Kigali time (Africa/Kigali, UTC+2, no daylight saving) is the single working zone of the
 * platform. This is the ONE place that knows the offset. See docs/TIMEZONE.md.
 *
 * Arithmetic only (no Intl, no process time zone), so results are identical on every host.
 */
export const KIGALI_TZ = 'Africa/Kigali';
export const KIGALI_OFFSET_MIN = 120;
export const KIGALI_OFFSET_MS = KIGALI_OFFSET_MIN * 60_000;
export const KIGALI_OFFSET_ISO = '+02:00';

export type TimeLang = 'en' | 'fr' | 'rw';

export interface KigaliParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday ... 6 = Saturday (same as DoctorSchedule.dayOfWeek). */
  dayOfWeek: number;
  /** 'YYYY-MM-DD' */
  date: string;
  /** 'HH:mm' */
  time: string;
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** The Kigali wall clock at a real instant. */
export function toKigaliParts(instant: Date): KigaliParts {
  const s = new Date(instant.getTime() + KIGALI_OFFSET_MS);
  const year = s.getUTCFullYear();
  const month = s.getUTCMonth() + 1;
  const day = s.getUTCDate();
  const hour = s.getUTCHours();
  const minute = s.getUTCMinutes();
  return {
    year,
    month,
    day,
    hour,
    minute,
    second: s.getUTCSeconds(),
    dayOfWeek: s.getUTCDay(),
    date: `${year}-${p2(month)}-${p2(day)}`,
    time: `${p2(hour)}:${p2(minute)}`,
  };
}

/** The real instant of a Kigali wall clock: date 'YYYY-MM-DD', time 'HH:mm' (or 'HH:mm:ss'). */
export function fromKigaliWallClock(date: string, time = '00:00'): Date {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(time);
  if (!d || !t) throw new RangeError('Invalid Kigali wall clock');
  const ms = t[4] ? Number(t[4].padEnd(3, '0')) : 0;
  const utc = Date.UTC(
    Number(d[1]),
    Number(d[2]) - 1,
    Number(d[3]),
    Number(t[1]),
    Number(t[2]),
    Number(t[3] ?? 0),
    ms,
  );
  if (Number.isNaN(utc)) throw new RangeError('Invalid Kigali wall clock');
  return new Date(utc - KIGALI_OFFSET_MS);
}

/** Day of week (0 = Sunday) of a calendar date 'YYYY-MM-DD'; independent of any time zone. */
export function dayOfWeekOfDate(date: string): number {
  return toKigaliParts(fromKigaliWallClock(date, '12:00')).dayOfWeek;
}

/** Real-instant bounds of the Kigali calendar day containing `instant` (inclusive). */
export function kigaliDayBounds(instant: Date): { start: Date; end: Date } {
  const { date } = toKigaliParts(instant);
  return {
    start: fromKigaliWallClock(date, '00:00:00.000'),
    end: fromKigaliWallClock(date, '23:59:59.999'),
  };
}

/** ISO string with the explicit +02:00 offset, e.g. 2026-05-20T09:00:00+02:00. */
export function toKigaliIso(instant: Date): string {
  const p = toKigaliParts(instant);
  return `${p.date}T${p.time}:${p2(p.second)}${KIGALI_OFFSET_ISO}`;
}

const LABEL: Record<TimeLang, string> = {
  en: 'Kigali time',
  fr: 'heure de Kigali',
  rw: 'isaha ya Kigali', // best effort, flagged for native review
};

export function kigaliLabel(lang: TimeLang = 'en'): string {
  return LABEL[lang] ?? LABEL.en;
}

/** "09:00 (Kigali time)". */
export function formatKigali(instant: Date, lang: TimeLang = 'en'): string {
  return `${toKigaliParts(instant).time} (${kigaliLabel(lang)})`;
}

const MONTHS: Record<TimeLang, string[]> = {
  en: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
  fr: [
    'janvier',
    'février',
    'mars',
    'avril',
    'mai',
    'juin',
    'juillet',
    'août',
    'septembre',
    'octobre',
    'novembre',
    'décembre',
  ],
  rw: [
    'Mutarama',
    'Gashyantare',
    'Werurwe',
    'Mata',
    'Gicurasi',
    'Kamena',
    'Nyakanga',
    'Kanama',
    'Nzeri',
    'Ukwakira',
    'Ugushyingo',
    'Ukuboza',
  ],
};
const WEEKDAYS: Record<TimeLang, string[]> = {
  en: [
    'Sunday',
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
  ],
  fr: ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'],
  rw: [
    'Ku cyumweru',
    'Kuwa mbere',
    'Kuwa kabiri',
    'Kuwa gatatu',
    'Kuwa kane',
    'Kuwa gatanu',
    'Kuwa gatandatu',
  ],
};

/** "Wednesday 20 May 2026, 09:00 (Kigali time)". */
export function formatKigaliDateTime(
  instant: Date,
  lang: TimeLang = 'en',
): string {
  const p = toKigaliParts(instant);
  return `${WEEKDAYS[lang][p.dayOfWeek]} ${p.day} ${MONTHS[lang][p.month - 1]} ${p.year}, ${formatKigali(instant, lang)}`;
}

// ---------------------------------------------------------------------------------------------
// How appointments.date is stored (see docs/TIMEZONE.md)
//
//   WALL_AS_UTC (default, matches existing data and the current web/mobile clients): the column
//     holds the Kigali wall clock written as if it were UTC, e.g. 09:00 Kigali is stored
//     09:00Z (real instant 07:00Z).
//   TRUE_UTC: the column holds the real instant (09:00 Kigali = 07:00Z).
//
// Every server-side use of a real instant (reminders, join window, "is it in the past", ICS,
// notification text) goes through appointmentInstant(); every wall-clock use (slots, shifts)
// through appointmentWall(). Flipping the mode is one env var plus the re-date script.
// ---------------------------------------------------------------------------------------------
export type AppointmentTimeMode = 'WALL_AS_UTC' | 'TRUE_UTC';

export function appointmentTimeMode(
  env: NodeJS.ProcessEnv = process.env,
): AppointmentTimeMode {
  return env.APPOINTMENT_TIME_MODE?.trim().toUpperCase() === 'TRUE_UTC'
    ? 'TRUE_UTC'
    : 'WALL_AS_UTC';
}

/** stored value minus the real instant, in ms (the 2 h shift of the legacy convention). */
export function storedShiftMs(env: NodeJS.ProcessEnv = process.env): number {
  return appointmentTimeMode(env) === 'WALL_AS_UTC' ? KIGALI_OFFSET_MS : 0;
}

/** Real instant at which the appointment starts. */
export function appointmentInstant(
  stored: Date,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  return new Date(stored.getTime() - storedShiftMs(env));
}

/** The value to store for a real instant. */
export function storedFromInstant(
  instant: Date,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  return new Date(instant.getTime() + storedShiftMs(env));
}

/** Kigali wall clock of a stored appointment date (what the doctor's schedule is expressed in). */
export function appointmentWall(
  stored: Date,
  env: NodeJS.ProcessEnv = process.env,
): KigaliParts {
  return toKigaliParts(appointmentInstant(stored, env));
}

/** Stored value for a Kigali wall clock. */
export function storedFromWall(
  date: string,
  time: string,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  return storedFromInstant(fromKigaliWallClock(date, time), env);
}

/**
 * Booking input -> value to store.
 *  - no offset ("2026-05-20T09:00")  = Kigali wall clock
 *  - explicit non-Z offset ("...+02:00") = that real instant (mode independent: preferred for clients)
 *  - "Z" = legacy label used by installed betas: the digits are the Kigali slot. In WALL_AS_UTC that is
 *    stored as given; in TRUE_UTC it is converted to the real instant too, so old clients keep booking the
 *    slot they picked after the flip. Set APPOINTMENT_Z_BOOKING=INSTANT to read Z as a real UTC instant
 *    (only once no installed client sends the legacy form any more).
 */
export function parseBookingDate(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  const s = input.trim();
  const m =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      s,
    );
  if (!m) return new Date(s);
  const [, d, t, zone] = m;
  if (!zone) return storedFromInstant(fromKigaliWallClock(d, t), env);
  // A zero offset is the same thing as Z (legacy label), however it is written.
  if (zone.toUpperCase() === 'Z' || /^[+-]00:?00$/.test(zone)) {
    if (zBookingIsInstant(env)) return new Date(s);
    return storedFromInstant(fromKigaliWallClock(d, t), env);
  }
  const instant = new Date(s);
  return Number.isNaN(instant.getTime())
    ? instant
    : storedFromInstant(instant, env);
}

/** `APPOINTMENT_Z_BOOKING=INSTANT`: a "Z" booking is a real UTC instant (default: the legacy Kigali slot digits). */
export function zBookingIsInstant(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.APPOINTMENT_Z_BOOKING?.trim().toUpperCase() === 'INSTANT';
}

/**
 * `APPOINTMENT_LEGACY_DATE_FIELD=true` (TRUE_UTC only): keep SERVING `date` as the legacy Kigali wall clock
 * labelled Z, so installed clients that print the UTC digits of `date` still show the right hour. The true
 * instant is always in `startsAt`. Storage stays TRUE_UTC. Turn off once old clients are gone.
 */
export function legacyDateFieldOn(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    appointmentTimeMode(env) === 'TRUE_UTC' &&
    env.APPOINTMENT_LEGACY_DATE_FIELD?.trim().toLowerCase() === 'true'
  );
}

/** Additive response helper: unambiguous start + Kigali wall clock of an appointment row. */
export function appointmentTimeFields(
  stored: Date,
  env: NodeJS.ProcessEnv = process.env,
) {
  const instant = appointmentInstant(stored, env);
  const w = toKigaliParts(instant);
  return {
    timeZone: KIGALI_TZ,
    startsAt: instant.toISOString(),
    localDate: w.date,
    localTime: w.time,
  };
}

export function withAppointmentTime<T extends { date?: Date | string | null }>(
  appt: T,
  env: NodeJS.ProcessEnv = process.env,
): T | (T & ReturnType<typeof appointmentTimeFields>) {
  if (!appt || !appt.date) return appt;
  const d = new Date(appt.date);
  if (Number.isNaN(d.getTime())) return appt;
  if (legacyDateFieldOn(env)) {
    // Idempotent: a row that already went through here keeps its startsAt, `date` is then the legacy value.
    const startsAt = (appt as { startsAt?: unknown }).startsAt;
    const known =
      typeof startsAt === 'string'
        ? new Date(startsAt)
        : appointmentInstant(d, env);
    const fields = appointmentTimeFields(known, {
      ...env,
      APPOINTMENT_TIME_MODE: 'TRUE_UTC',
    });
    return {
      ...appt,
      ...fields,
      date: new Date(known.getTime() + KIGALI_OFFSET_MS).toISOString(),
    } as unknown as T & ReturnType<typeof appointmentTimeFields>;
  }
  return { ...appt, ...appointmentTimeFields(d, env) };
}

/** Maps a list of appointment rows (or any rows with a `date`) to rows with the additive time fields. */
export function withAppointmentTimes<T extends { date?: Date | string | null }>(
  rows: T[],
  env: NodeJS.ProcessEnv = process.env,
) {
  return rows.map((r) => withAppointmentTime(r, env));
}

/** Adds the additive time fields to a nested `appointment: { date }` (or another key) of a row. */
export function withNestedAppointmentTime<
  T extends Record<string, any>,
  K extends string = 'appointment',
>(
  row: T,
  key: K = 'appointment' as K,
  env: NodeJS.ProcessEnv = process.env,
): T {
  const inner = row?.[key];
  if (!inner || typeof inner !== 'object' || !inner.date) return row;
  return { ...row, [key]: withAppointmentTime(inner, env) };
}

/**
 * Stored-value window `[start, end)` of the Kigali calendar day containing `now`, for filtering
 * `appointments.date` in either storage mode (WALL_AS_UTC: Kigali midnight labelled Z;
 * TRUE_UTC: the real instant of Kigali midnight).
 */
export function storedKigaliDay(
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): { start: Date; end: Date } {
  const { date } = toKigaliParts(now);
  const start = storedFromWall(date, '00:00', env);
  return { start, end: new Date(start.getTime() + 24 * 3_600_000) };
}

/**
 * A leave range bound (a date typed by a person, sent as `...Z`: the digits are the Kigali calendar day)
 * as a value comparable with `appointments.date` in the current storage mode. Unchanged in WALL_AS_UTC;
 * 2 h earlier in TRUE_UTC (Kigali midnight is 22:00Z of the day before).
 */
export function leaveBoundToStored(
  bound: Date,
  env: NodeJS.ProcessEnv = process.env,
): Date {
  return new Date(bound.getTime() - (KIGALI_OFFSET_MS - storedShiftMs(env)));
}
