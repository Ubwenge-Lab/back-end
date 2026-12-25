import {
  appointmentInstant,
  appointmentTimeFields,
  appointmentTimeMode,
  appointmentWall,
  dayOfWeekOfDate,
  formatKigali,
  formatKigaliDateTime,
  fromKigaliWallClock,
  kigaliDayBounds,
  parseBookingDate,
  storedFromWall,
  toKigaliIso,
  toKigaliParts,
  withAppointmentTime,
} from './kigali';

const WALL = {} as NodeJS.ProcessEnv;
const TRUE_UTC = { APPOINTMENT_TIME_MODE: 'TRUE_UTC' } as NodeJS.ProcessEnv;

describe('Kigali time util', () => {
  it('converts an instant to the Kigali wall clock (UTC+2, no DST)', () => {
    const p = toKigaliParts(new Date('2026-07-01T07:00:00Z'));
    expect(p).toMatchObject({
      date: '2026-07-01',
      time: '09:00',
      dayOfWeek: 3,
    });
    // crosses midnight
    expect(toKigaliParts(new Date('2026-12-31T22:30:00Z'))).toMatchObject({
      date: '2027-01-01',
      time: '00:30',
      dayOfWeek: 5,
    });
    // same offset in winter and summer
    expect(toKigaliParts(new Date('2026-01-15T07:00:00Z')).time).toBe('09:00');
  });

  it('round-trips wall clock <-> instant', () => {
    const d = fromKigaliWallClock('2026-05-20', '09:30');
    expect(d.toISOString()).toBe('2026-05-20T07:30:00.000Z');
    expect(toKigaliParts(d).time).toBe('09:30');
    expect(fromKigaliWallClock('2026-05-20', '00:15').toISOString()).toBe(
      '2026-05-19T22:15:00.000Z',
    );
    expect(() => fromKigaliWallClock('nope', '09:00')).toThrow();
  });

  it('day of week and Kigali day bounds', () => {
    expect(dayOfWeekOfDate('2026-05-20')).toBe(3);
    expect(dayOfWeekOfDate('2026-05-24')).toBe(0);
    const b = kigaliDayBounds(new Date('2026-05-20T22:30:00Z')); // 00:30 on the 21st in Kigali
    expect(b.start.toISOString()).toBe('2026-05-20T22:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-05-21T21:59:59.999Z');
  });

  it('formats with the zone label in en / fr / rw', () => {
    const d = new Date('2026-05-20T07:00:00Z');
    expect(formatKigali(d)).toBe('09:00 (Kigali time)');
    expect(formatKigali(d, 'fr')).toBe('09:00 (heure de Kigali)');
    expect(formatKigali(d, 'rw')).toBe('09:00 (isaha ya Kigali)');
    expect(formatKigaliDateTime(d)).toBe(
      'Wednesday 20 May 2026, 09:00 (Kigali time)',
    );
    expect(toKigaliIso(d)).toBe('2026-05-20T09:00:00+02:00');
  });

  describe('appointment storage modes', () => {
    it('defaults to WALL_AS_UTC (existing data) and reads TRUE_UTC', () => {
      expect(appointmentTimeMode(WALL)).toBe('WALL_AS_UTC');
      expect(appointmentTimeMode(TRUE_UTC)).toBe('TRUE_UTC');
    });

    it('WALL_AS_UTC: 09:00Z stored means 09:00 Kigali = 07:00Z real', () => {
      const stored = new Date('2026-05-20T09:00:00Z');
      expect(appointmentInstant(stored, WALL).toISOString()).toBe(
        '2026-05-20T07:00:00.000Z',
      );
      expect(appointmentWall(stored, WALL).time).toBe('09:00');
      expect(storedFromWall('2026-05-20', '09:00', WALL).toISOString()).toBe(
        '2026-05-20T09:00:00.000Z',
      );
    });

    it('TRUE_UTC: the column is the real instant', () => {
      const stored = new Date('2026-05-20T07:00:00Z');
      expect(appointmentInstant(stored, TRUE_UTC)).toEqual(stored);
      expect(appointmentWall(stored, TRUE_UTC).time).toBe('09:00');
      expect(storedFromWall('2026-05-20', '09:00', TRUE_UTC)).toEqual(stored);
    });

    it('parseBookingDate: offset and no-offset inputs mean the same slot in both modes', () => {
      for (const env of [WALL, TRUE_UTC]) {
        const a = parseBookingDate('2026-05-20T09:00:00+02:00', env);
        const b = parseBookingDate('2026-05-20T09:00', env);
        const c = parseBookingDate('2026-05-20T07:00:00.000Z', env);
        expect(a).toEqual(b);
        expect(appointmentWall(a, env).time).toBe('09:00');
        // a "Z" input is stored as given (legacy), so it only equals the slot in TRUE_UTC
        expect(c.toISOString()).toBe('2026-05-20T07:00:00.000Z');
      }
      // legacy clients: 09:00Z is the 09:00 slot in WALL_AS_UTC
      expect(
        appointmentWall(
          parseBookingDate('2026-05-20T09:00:00.000Z', WALL),
          WALL,
        ).time,
      ).toBe('09:00');
      expect(parseBookingDate('garbage').getTime()).toBeNaN();
    });

    it('response helper adds unambiguous start + Kigali wall clock', () => {
      const f = appointmentTimeFields(new Date('2026-05-20T09:00:00Z'), WALL);
      expect(f).toEqual({
        timeZone: 'Africa/Kigali',
        startsAt: '2026-05-20T07:00:00.000Z',
        localDate: '2026-05-20',
        localTime: '09:00',
      });
      const row = withAppointmentTime(
        { id: 'x', date: new Date('2026-05-20T09:00:00Z') },
        WALL,
      );
      expect(row).toMatchObject({ id: 'x', localTime: '09:00' });
      expect(withAppointmentTime({ id: 'y', date: null }, WALL)).toEqual({
        id: 'y',
        date: null,
      });
    });
  });
});
