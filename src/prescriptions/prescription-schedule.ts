/**
 * Conservative reading of a prescription line's free-text frequency/duration into numbers the
 * mobile app can use to build on-device reminders. It only reports what the text says clearly:
 * anything ambiguous, ranged, "as needed" or unfamiliar yields null. It never infers a dose,
 * never fills a gap and never gives advice.
 */
export interface ScheduleHint {
  timesPerDay: number;
  /** null when the duration text is missing or unclear. */
  days: number | null;
}

const MAX_TIMES_PER_DAY = 6;
const MAX_DAYS = 365;

const WORD_NUMBER: Record<string, number> = {
  one: 1,
  once: 1,
  un: 1,
  une: 1,
  two: 2,
  twice: 2,
  deux: 2,
  three: 3,
  thrice: 3,
  trois: 3,
  four: 4,
  quatre: 4,
  five: 5,
  cinq: 5,
  six: 6,
};

/** Anything that makes the frequency non-fixed or non-daily: never guess. */
const UNSURE =
  /\b(prn|as needed|if needed|when needed|when required|as required|needed|besoin|weekly|week|monthly|month|every other|alternate|fortnight|hebdo|semaine|mois|stat|once only|single dose|sos)\b|\d\s*(?:-|–|to|à|ou|or)\s*\d/i;

function num(tok: string): number | null {
  const t = tok.toLowerCase();
  if (/^\d{1,2}$/.test(t)) return Number(t);
  return WORD_NUMBER[t] ?? null;
}

function valid(n: number | null, max: number): n is number {
  return n !== null && Number.isInteger(n) && n >= 1 && n <= max;
}

export function parseTimesPerDay(frequency?: string | null): number | null {
  const text = (frequency ?? '').trim().toLowerCase();
  if (!text || text.length > 80 || UNSURE.test(text)) return null;
  const found = new Set<number>();
  const add = (n: number | null) => {
    if (valid(n, MAX_TIMES_PER_DAY)) found.add(n);
    else found.add(-1); // matched but out of range: unsure
  };

  // Standard abbreviations (whole word).
  const abbr: [RegExp, number][] = [
    [/\b(od|qd|o\.d\.|q\.d\.)\b/, 1],
    [/\b(bd|bid|b\.d\.|b\.i\.d\.)\b/, 2],
    [/\b(tds|tid|t\.d\.s\.|t\.i\.d\.)\b/, 3],
    [/\b(qds|qid|q\.d\.s\.|q\.i\.d\.)\b/, 4],
  ];
  for (const [re, n] of abbr) if (re.test(text)) found.add(n);

  if (
    /\b(once|one time|1 time|daily once)\b.*\b(daily|a day|per day|each day|every day|par jour)\b|\b(once daily|once a day|once per day|every day|each day|daily|une fois par jour|une fois\/jour)\b/.test(
      text,
    ) &&
    !/\b\d+\s*(times|x|fois)\b/.test(text) &&
    !/\b(twice|thrice|two|three|four)\b/.test(text)
  ) {
    found.add(1);
  }
  if (/\b(twice|two times)\b/.test(text) && /\b(day|daily|jour)\b/.test(text))
    found.add(2);
  if (
    /\b(thrice|three times)\b/.test(text) &&
    /\b(day|daily|jour)\b/.test(text)
  )
    found.add(3);
  if (/\bfour times\b/.test(text) && /\b(day|daily)\b/.test(text)) found.add(4);

  // "3 times daily", "3 times a day", "3x daily", "3x/day", "3 fois par jour", "3 per day", "3/day"
  const re =
    /\b(\d{1,2}|one|two|three|four|five|six|deux|trois|quatre|cinq)\s*(?:times|x|fois|\/|per)\s*(?:a |per |par |\/)?\s*(?:day|daily|jour|d)\b/g;
  for (const m of text.matchAll(re)) add(num(m[1]));

  // "every 8 hours" -> only when 24 divides evenly.
  const h = /\bevery\s+(\d{1,2})\s*(?:hours?|hrs?|h)\b|\bq(\d{1,2})h\b/.exec(
    text,
  );
  if (h) {
    const n = Number(h[1] ?? h[2]);
    if (n >= 4 && 24 % n === 0) found.add(24 / n);
    else found.add(-1);
  }

  if (found.size !== 1) return null;
  const only = [...found][0];
  return only > 0 ? only : null;
}

export function parseDays(duration?: string | null): number | null {
  const text = (duration ?? '').trim().toLowerCase();
  if (!text || text.length > 60) return null;
  if (/\d\s*(?:-|–|to|à|ou|or)\s*\d/.test(text)) return null;
  if (
    /\b(month|mois|ongoing|until|finished|continu|indefinite|long.?term|life)\b/.test(
      text,
    )
  )
    return null;
  const m =
    /^(?:for\s+|x\s*|pendant\s+)?(\d{1,3}|one|two|three|four|five|six|seven|ten|fourteen)\s*(days?|d|jours?|j|weeks?|wks?|w|semaines?)\.?$/.exec(
      text,
    );
  if (!m) return null;
  const words: Record<string, number> = {
    ...WORD_NUMBER,
    seven: 7,
    ten: 10,
    fourteen: 14,
  };
  const n = /^\d+$/.test(m[1]) ? Number(m[1]) : words[m[1]];
  if (!n) return null;
  const unit = m[2][0];
  const days = unit === 'w' || unit === 's' ? n * 7 : n;
  return days >= 1 && days <= MAX_DAYS ? days : null;
}

export function parseSchedule(
  frequency?: string | null,
  duration?: string | null,
): ScheduleHint | null {
  const timesPerDay = parseTimesPerDay(frequency);
  if (timesPerDay === null) return null;
  return { timesPerDay, days: parseDays(duration) };
}
