import { getPharmacyStatus, kigaliMinutesOfDay } from './pharmacy.mapper';

/** The previous implementation, kept as the behavioural reference. */
function legacyStatus(hours: string, now: Date): 'OPEN' | 'CLOSED' {
  if (!hours) return 'CLOSED';
  const [openTimeStr, closedTimeStr] = hours.split('-');
  if (!openTimeStr || !closedTimeStr) return 'CLOSED';
  const kigaliDate = new Date(
    now.toLocaleString('en-US', { timeZone: 'Africa/Kigali' }),
  );
  const cur = kigaliDate.getHours() * 60 + kigaliDate.getMinutes();
  const [oh, om] = openTimeStr.split(':').map(Number);
  const [ch, cm] = closedTimeStr.split(':').map(Number);
  const open = oh * 60 + om;
  const close = ch * 60 + cm;
  if (open < close) {
    if (open <= cur && cur <= close) return 'OPEN';
  } else if (cur >= open || cur <= close) {
    return 'OPEN';
  }
  return 'CLOSED';
}

/** Build an instant from a Kigali wall-clock time (UTC+2). */
const kigali = (hh: number, mm: number, day = 15) =>
  new Date(Date.UTC(2026, 5, day, hh - 2, mm, 30));

describe('kigaliMinutesOfDay', () => {
  it.each([
    ['2026-06-15T22:00:00Z', 0], // 00:00 Kigali (next day)
    ['2026-06-15T21:59:59Z', 23 * 60 + 59],
    ['2026-06-15T00:00:00Z', 120],
    ['2026-12-31T23:30:00Z', 90], // year boundary, 01:30 Kigali
  ])('%s -> %i', (iso, minutes) => {
    expect(kigaliMinutesOfDay(new Date(iso))).toBe(minutes);
  });
});

describe('getPharmacyStatus', () => {
  type Row = [string, string | null, [number, number], 'OPEN' | 'CLOSED'];
  const rows: Row[] = [
    ['same-day, before opening', '08:00-20:00', [7, 59], 'CLOSED'],
    ['same-day, exactly at opening', '08:00-20:00', [8, 0], 'OPEN'],
    ['same-day, midday', '08:00-20:00', [12, 0], 'OPEN'],
    ['same-day, last open minute', '08:00-20:00', [20, 0], 'OPEN'],
    ['same-day, one minute after close', '08:00-20:00', [20, 1], 'CLOSED'],
    ['same-day, just after midnight', '08:00-20:00', [0, 0], 'CLOSED'],
    ['same-day, 23:59', '08:00-20:00', [23, 59], 'CLOSED'],
    ['overnight, evening open', '20:00-06:00', [22, 30], 'OPEN'],
    ['overnight, exactly midnight', '20:00-06:00', [0, 0], 'OPEN'],
    ['overnight, early morning', '20:00-06:00', [5, 59], 'OPEN'],
    ['overnight, closing minute', '20:00-06:00', [6, 0], 'OPEN'],
    ['overnight, after closing', '20:00-06:00', [6, 1], 'CLOSED'],
    ['overnight, midday', '20:00-06:00', [12, 0], 'CLOSED'],
    ['overnight, 19:59', '20:00-06:00', [19, 59], 'CLOSED'],
    ['overnight, 20:00', '20:00-06:00', [20, 0], 'OPEN'],
    ['24h (00:00-23:59) at 23:59', '00:00-23:59', [23, 59], 'OPEN'],
    ['24h (00:00-23:59) at 00:00', '00:00-23:59', [0, 0], 'OPEN'],
    [
      'open==close treated as always open (legacy)',
      '08:00-08:00',
      [3, 0],
      'OPEN',
    ],
    ['empty hours', '', [12, 0], 'CLOSED'],
    ['null hours', null, [12, 0], 'CLOSED'],
    ['missing close', '08:00-', [12, 0], 'CLOSED'],
    ['garbage', 'closed', [12, 0], 'CLOSED'],
    ['non numeric', 'aa:bb-cc:dd', [12, 0], 'CLOSED'],
  ];

  it.each(rows)('%s (%s at %j) -> %s', (_n, hours, [h, m], expected) => {
    expect(getPharmacyStatus(hours as string, kigali(h, m))).toBe(expected);
  });

  it('uses Kigali time, not UTC (21:30 UTC is 23:30 Kigali)', () => {
    const now = new Date('2026-06-15T21:30:00Z');
    expect(getPharmacyStatus('22:00-23:45', now)).toBe('OPEN');
    expect(getPharmacyStatus('08:00-20:00', now)).toBe('CLOSED');
  });

  it('is identical to the old Intl-based implementation for every minute of the day, across seasons', () => {
    const hoursSamples = [
      '08:00-20:00',
      '20:00-06:00',
      '00:00-23:59',
      '09:30-18:15',
      '22:00-02:00',
      '08:00-08:00',
      '23:59-00:00',
    ];
    for (const day of [
      '2026-01-15',
      '2026-03-29', // EU DST change: must not matter for Kigali
      '2026-06-15',
      '2026-10-25',
      '2026-12-31',
    ]) {
      for (let minute = 0; minute < 24 * 60; minute += 1) {
        const now = new Date(Date.parse(`${day}T00:00:30Z`) + minute * 60000);
        for (const hours of hoursSamples) {
          expect(getPharmacyStatus(hours, now)).toBe(legacyStatus(hours, now));
        }
      }
    }
  });

  it('defaults to the current time when no instant is given', () => {
    expect(['OPEN', 'CLOSED']).toContain(getPharmacyStatus('00:00-23:59'));
  });
});
