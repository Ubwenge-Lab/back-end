/**
 * TRUE_UTC readiness (docs/TIMEZONE-SWITCH.md): the same real-world scenario must behave identically in
 * WALL_AS_UTC (stored = real instant + 2 h) and TRUE_UTC (stored = real instant), with exact instants
 * around Kigali midnight (22:00Z-02:00Z), reminder lead windows, an 08:00 local doctor schedule and
 * clients that send or read Z-labelled strings.
 */
import {
  appointmentInstant,
  appointmentTimeFields,
  appointmentWall,
  leaveBoundToStored,
  parseBookingDate,
  storedFromInstant,
  storedKigaliDay,
  withAppointmentTime,
  withAppointmentTimes,
  withNestedAppointmentTime,
} from './kigali';
import { AppointmentRemindersService } from '../../appointments/appointment-reminders.service';
import { AvailabilityService } from '../../doctors/availability/availability.service';
import { appointmentDay } from '../../referrals/utils/referral-pdf.builder';

const H = 3600_000;
const MIN = 60_000;
const MODES = ['WALL_AS_UTC', 'TRUE_UTC'] as const;
type Mode = (typeof MODES)[number];
const envOf = (m: Mode) =>
  (m === 'TRUE_UTC'
    ? { APPOINTMENT_TIME_MODE: 'TRUE_UTC' }
    : {}) as NodeJS.ProcessEnv;
const shift = (m: Mode) => (m === 'TRUE_UTC' ? 0 : 2 * H);
const stored = (m: Mode, realIso: string) =>
  new Date(new Date(realIso).getTime() + shift(m));

describe.each(MODES)('time rules in %s', (mode) => {
  const env = envOf(mode);
  const saved = process.env.APPOINTMENT_TIME_MODE;
  beforeEach(() => {
    if (mode === 'TRUE_UTC') process.env.APPOINTMENT_TIME_MODE = 'TRUE_UTC';
    else delete process.env.APPOINTMENT_TIME_MODE;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.APPOINTMENT_TIME_MODE;
    else process.env.APPOINTMENT_TIME_MODE = saved;
    jest.useRealTimers();
  });

  describe('Kigali midnight and the 22:00-02:00 UTC boundary', () => {
    // real instant -> expected Kigali date/time
    const cases: [string, string, string][] = [
      ['2026-12-26T21:59:00Z', '2026-12-26', '23:59'],
      ['2026-12-26T22:00:00Z', '2026-12-27', '00:00'],
      ['2026-12-26T22:30:00Z', '2026-12-27', '00:30'],
      ['2026-12-26T23:59:00Z', '2026-12-27', '01:59'],
      ['2026-12-27T00:00:00Z', '2026-12-27', '02:00'],
      ['2026-12-27T01:59:00Z', '2026-12-27', '03:59'],
      ['2026-12-31T22:00:00Z', '2027-01-01', '00:00'], // new year in Kigali
    ];
    it.each(cases)('stored real %s reads %s %s', (real, day, time) => {
      const s = stored(mode, real);
      expect(appointmentInstant(s, env).toISOString()).toBe(
        new Date(real).toISOString(),
      );
      expect(appointmentWall(s, env)).toMatchObject({ date: day, time });
      expect(appointmentTimeFields(s, env)).toEqual({
        timeZone: 'Africa/Kigali',
        startsAt: new Date(real).toISOString(),
        localDate: day,
        localTime: time,
      });
    });

    it('the Kigali day window holds exactly the 24 h of that Kigali day', () => {
      const now = new Date('2026-12-26T23:10:00Z'); // 01:10 on 27 Dec in Kigali
      const day = storedKigaliDay(now, env);
      expect(day.end.getTime() - day.start.getTime()).toBe(24 * H);
      const inside = (real: string) => {
        const s = stored(mode, real);
        return s >= day.start && s < day.end;
      };
      expect(inside('2026-12-26T21:59:59Z')).toBe(false); // 23:59:59 on the 26th
      expect(inside('2026-12-26T22:00:00Z')).toBe(true); // 00:00 on the 27th
      expect(inside('2026-12-27T21:59:59Z')).toBe(true); // 23:59:59 on the 27th
      expect(inside('2026-12-27T22:00:00Z')).toBe(false);
    });

    it('a walk-in "now" is stored in the current convention', () => {
      const now = new Date('2026-12-26T22:15:00Z');
      expect(appointmentWall(storedFromInstant(now, env), env).time).toBe(
        '00:15',
      );
    });
  });

  describe('booking strings (clients that send or read Z)', () => {
    const slotInstant = '2030-03-12T07:00:00.000Z'; // 09:00 in Kigali
    it.each([
      '2030-03-12T09:00:00+02:00', // current web and mobile
      '2030-03-12T09:00', // no offset
      '2030-03-12T09:00:00.000Z', // installed betas that send the slot digits with Z
      '2030-03-12T09:00:00+00:00', // same legacy label written differently
    ])('%s books the 09:00 Kigali slot', (input) => {
      const d = parseBookingDate(input, env);
      expect(appointmentInstant(d, env).toISOString()).toBe(slotInstant);
      expect(appointmentWall(d, env).time).toBe('09:00');
    });

    it('APPOINTMENT_Z_BOOKING=INSTANT reads Z as a real instant (TRUE_UTC only changes the stored value)', () => {
      const strict = { ...env, APPOINTMENT_Z_BOOKING: 'INSTANT' };
      const d = parseBookingDate('2030-03-12T07:00:00.000Z', strict);
      expect(d.toISOString()).toBe('2030-03-12T07:00:00.000Z');
      expect(parseBookingDate('2030-03-12T09:00:00+02:00', strict)).toEqual(
        parseBookingDate('2030-03-12T09:00:00+02:00', env),
      );
    });

    it('a non-Kigali offset is converted through the real instant', () => {
      const d = parseBookingDate('2030-03-12T03:00:00-04:00', env); // = 07:00Z = 09:00 Kigali
      expect(appointmentWall(d, env).time).toBe('09:00');
    });
  });

  describe('reminders: lead windows and wording from exact instants', () => {
    function build(
      rows: { id: string; real: string; type?: string; createdAt?: string }[],
    ) {
      const appts = rows.map((r) => ({
        id: r.id,
        status: 'SCHEDULED',
        date: stored(mode, r.real),
        createdAt: new Date(r.createdAt ?? '2026-12-01T00:00:00Z'),
        type: r.type ?? 'IN_PERSON',
        patient: { userId: `pat-${r.id}` },
        doctor: { userId: `doc-${r.id}` },
      }));
      const prisma: any = {
        appointment: {
          findMany: jest.fn(async ({ where }: any) =>
            appts.filter(
              (a) => a.date > where.date.gt && a.date <= where.date.lte,
            ),
          ),
        },
        user: {
          findMany: jest.fn(async ({ where }: any) =>
            where.id.in.map((id: string) => ({ id, locale: null })),
          ),
        },
        notificationPref: { findMany: jest.fn(async () => []) },
        reminderLog: {
          createMany: jest.fn(async () => ({ count: 1 })),
          deleteMany: jest.fn(async () => ({ count: 1 })),
        },
      };
      const created: any[] = [];
      const notifications: any = {
        create: jest.fn(async (n: any) => (created.push(n), { id: 'n' })),
      };
      return {
        svc: new AppointmentRemindersService(prisma, notifications),
        created,
      };
    }

    it('1 h before a 00:30 Kigali visit (22:30Z): fires at 21:30Z, says 00:30, not 02:30 or 22:30', async () => {
      const { svc, created } = build([
        { id: 'm', real: '2026-12-26T22:30:00Z' },
      ]);
      expect((await svc.run(new Date('2026-12-26T21:29:00Z'))).sent).toBe(0); // 61 min before
      expect((await svc.run(new Date('2026-12-26T21:30:00Z'))).sent).toBe(2); // exactly 60 min
      expect(created[0].message).toMatch(/at 00:30 \(Kigali time\)/);
      expect(created[0].pushParams).toMatchObject({
        variant: 'h1',
        minutes: 60,
      });
    });

    it('24 h reminder: "tomorrow" is the Kigali tomorrow, also for a 00:30 visit', async () => {
      // now = 00:30 on 26 Dec Kigali (22:30Z on the 25th); visit 00:30 on 27 Dec Kigali => in 24 h, tomorrow
      const { svc, created } = build([
        { id: 'd', real: '2026-12-26T22:30:00Z' },
      ]);
      await svc.run(new Date('2026-12-25T22:30:00Z'));
      expect(created[0].pushParams.day).toBe('tomorrow');
      expect(created[0].message).toBe(
        'Appointment tomorrow at 00:30 (Kigali time)',
      );
    });

    it('10 minute lead and the stale boundary', async () => {
      const real = '2026-12-26T06:00:00Z'; // 08:00 Kigali
      const a = build([{ id: 'x', real }]);
      // 11 min before: only the lead of 60 is crossed and (grace) still fresh => the H1 reminder, not the 10-min one
      const early = await a.svc.findDueAll(new Date('2026-12-26T05:49:00Z'));
      expect(early.map((d) => d.kind)).toEqual(['H1']);
      const near = await a.svc.findDueAll(new Date('2026-12-26T05:50:00Z'));
      expect(near.map((d) => d.kind)).toEqual(['M10']);
      // the moment it starts: nothing
      expect(await a.svc.findDueAll(new Date(real))).toEqual([]);
    });

    it('never reminds for a visit that already started, in either mode', async () => {
      const { svc } = build([{ id: 'p', real: '2026-12-26T06:00:00Z' }]);
      expect(await svc.findDueAll(new Date('2026-12-26T06:00:01Z'))).toEqual(
        [],
      );
    });
  });

  describe('slots for a doctor with an 08:00-10:00 Kigali shift', () => {
    function prismaWith(rows: { real: string }[]) {
      return {
        doctorSchedule: {
          findMany: jest.fn(async () => [
            { startTime: '08:00', endTime: '10:00', dayOfWeek: 2 },
          ]),
        },
        appointment: {
          findMany: jest.fn(async ({ where }: any) =>
            rows
              .map((r) => ({ date: stored(mode, r.real) }))
              .filter(
                (r) => r.date >= where.date.gte && r.date <= where.date.lte,
              ),
          ),
        },
      } as any;
    }

    it('offers 08:00, 08:30, 09:00, 09:30 on Tuesday 12 Mar 2030', async () => {
      const r = await new AvailabilityService(prismaWith([])).calculateSlots(
        'd',
        '2030-03-12',
      );
      expect(r.slots).toEqual(['08:00', '08:30', '09:00', '09:30']);
      expect(r).toMatchObject({
        timeZone: 'Africa/Kigali',
        utcOffset: '+02:00',
      });
    });

    it('a booking at 08:00 Kigali (06:00Z) hides 08:00 only; one at 00:30 Kigali the same day hides nothing', async () => {
      const r = await new AvailabilityService(
        prismaWith([
          { real: '2030-03-12T06:00:00Z' },
          { real: '2030-03-11T22:30:00Z' },
        ]),
      ).calculateSlots('d', '2030-03-12');
      expect(r.slots).toEqual(['08:30', '09:00', '09:30']);
    });

    it('a booking at 23:30 Kigali the day before (21:30Z) does not leak into the next day', async () => {
      const r = await new AvailabilityService(
        prismaWith([{ real: '2030-03-11T21:30:00Z' }]),
      ).calculateSlots('d', '2030-03-12');
      expect(r.slots).toHaveLength(4);
    });
  });

  describe('leave range bounds against stored appointment dates', () => {
    it('a leave on 5-7 Jan (sent as 00:00Z digits) covers 00:30 Kigali on the 5th and 23:30 on the 7th, not 23:30 on the 4th', () => {
      const from = leaveBoundToStored(new Date('2027-01-05T00:00:00Z'), env);
      const to = leaveBoundToStored(new Date('2027-01-07T23:59:59Z'), env);
      const covered = (real: string) => {
        const s = stored(mode, real);
        return s >= from && s <= to;
      };
      expect(covered('2027-01-04T22:30:00Z')).toBe(true); // 00:30 on the 5th in Kigali
      expect(covered('2027-01-04T21:59:00Z')).toBe(false); // 23:59 on the 4th
      expect(covered('2027-01-07T21:30:00Z')).toBe(true); // 23:30 on the 7th
      expect(covered('2027-01-07T22:30:00Z')).toBe(false); // 00:30 on the 8th
    });
  });
});

describe('legacy `date` field (TRUE_UTC only, APPOINTMENT_LEGACY_DATE_FIELD=true)', () => {
  const on = {
    APPOINTMENT_TIME_MODE: 'TRUE_UTC',
    APPOINTMENT_LEGACY_DATE_FIELD: 'true',
  } as NodeJS.ProcessEnv;
  const row = { id: 'a', date: new Date('2030-03-12T07:00:00.000Z') }; // stored real 07:00Z = 09:00 Kigali

  it('keeps serving the wall clock labelled Z, with the true instant in startsAt', () => {
    expect(withAppointmentTime(row, on)).toMatchObject({
      id: 'a',
      date: '2030-03-12T09:00:00.000Z',
      startsAt: '2030-03-12T07:00:00.000Z',
      localDate: '2030-03-12',
      localTime: '09:00',
      timeZone: 'Africa/Kigali',
    });
  });

  it('crosses midnight correctly (00:30 Kigali stored 22:30Z the day before)', () => {
    const r: any = withAppointmentTime(
      { date: new Date('2030-03-11T22:30:00.000Z') },
      on,
    );
    expect(r.date).toBe('2030-03-12T00:30:00.000Z');
    expect(r.startsAt).toBe('2030-03-11T22:30:00.000Z');
    expect(r.localDate).toBe('2030-03-12');
  });

  it('is idempotent (a row passed through twice is not shifted twice) and works nested / in lists', () => {
    const once: any = withAppointmentTime(row, on);
    const twice: any = withAppointmentTime(once, on);
    expect(twice.date).toBe(once.date);
    expect(twice.startsAt).toBe(once.startsAt);
    expect((withAppointmentTimes([row], on)[0] as any).date).toBe(
      '2030-03-12T09:00:00.000Z',
    );
    expect(
      (
        withNestedAppointmentTime(
          { appointment: row },
          'appointment',
          on,
        ) as any
      ).appointment.date,
    ).toBe('2030-03-12T09:00:00.000Z');
  });

  it('is off by default and does nothing in WALL_AS_UTC', () => {
    const plainTrue = {
      APPOINTMENT_TIME_MODE: 'TRUE_UTC',
    } as NodeJS.ProcessEnv;
    expect((withAppointmentTime(row, plainTrue) as any).date).toEqual(row.date);
    const wallWithFlag = {
      APPOINTMENT_LEGACY_DATE_FIELD: 'true',
    } as NodeJS.ProcessEnv;
    expect((withAppointmentTime(row, wallWithFlag) as any).date).toEqual(
      row.date,
    );
  });
});

describe('referral PDF day', () => {
  it('uses the Kigali day, not the server UTC day', () => {
    // 00:30 on 27 Dec in Kigali; as a real instant it is still the 26th in UTC
    const date = new Date('2026-12-26T22:30:00Z');
    expect(appointmentDay({ date })).toBe(
      new Date(date).toLocaleDateString('en-GB'),
    );
    expect(appointmentDay({ date, localDate: '2026-12-27' })).toBe(
      '27/12/2026',
    );
  });
});
