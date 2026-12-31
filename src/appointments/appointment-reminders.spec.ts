import {
  AppointmentRemindersService,
  reminderGraceMs,
  parseReminderLeads,
  kindForLead,
} from './appointment-reminders.service';
import { remindersEnabled } from './appointment-reminders.cron';

const NOW = new Date('2026-12-26T08:00:00Z');
const H = 3600_000;

function build(
  appts: any[],
  opts: { optOut?: string[]; createFails?: boolean } = {},
) {
  const logs = new Set<string>();
  const created: any[] = [];
  const prisma: any = {
    appointment: {
      findMany: jest.fn(async ({ where }: any) =>
        appts.filter(
          (a) =>
            a.status === where.status &&
            a.date > where.date.gt &&
            a.date <= where.date.lte,
        ),
      ),
    },
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        where.id.in.map((id: string) => ({
          id,
          locale: id.startsWith('fr') ? 'fr' : null,
        })),
      ),
    },
    notificationPref: {
      findMany: jest.fn(async () =>
        (opts.optOut ?? []).map((userId) => ({
          userId,
          appointmentReminders: false,
        })),
      ),
    },
    reminderLog: {
      createMany: jest.fn(async ({ data }: any) => {
        const k = `${data[0].appointmentId}|${data[0].userId}|${data[0].kind}`;
        if (logs.has(k)) return { count: 0 };
        logs.add(k);
        return { count: 1 };
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        logs.delete(`${where.appointmentId}|${where.userId}|${where.kind}`);
        return { count: 1 };
      }),
    },
  };
  const notifications: any = {
    create: jest.fn(async (n: any) => {
      if (opts.createFails) return null;
      created.push(n);
      return { id: `n${created.length}` };
    }),
  };
  return {
    svc: new AppointmentRemindersService(prisma, notifications),
    prisma,
    created,
    logs,
  };
}

const appt = (id: string, inMs: number, extra: any = {}) => ({
  id,
  status: 'SCHEDULED',
  // stored as the Kigali wall clock labelled Z (default mode): real start + 2 h
  date: new Date(NOW.getTime() + inMs + 2 * H),
  createdAt: new Date(NOW.getTime() - 48 * H),
  type: 'IN_PERSON',
  patient: { userId: `pat-${id}` },
  doctor: { userId: `doc-${id}` },
  ...extra,
});

describe('AppointmentRemindersService (fake clock)', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it('sends the 24 h reminder to patient and doctor, once, with Kigali time and day word', async () => {
    const { svc, created } = build([appt('a1', 24 * H)]);
    const r1 = await svc.run(new Date());
    expect(r1.sent).toBe(2);
    expect(created.map((c) => c.userId).sort()).toEqual(['doc-a1', 'pat-a1']);
    expect(created[0]).toMatchObject({
      type: 'APPOINTMENT_REMINDER',
      appointmentId: 'a1',
      message: 'Appointment tomorrow at 10:00 (Kigali time)',
    });
    // Next job tick (5 min later) and again: nothing more.
    jest.setSystemTime(new Date(NOW.getTime() + 5 * 60_000));
    expect((await svc.run(new Date())).sent).toBe(0);
    expect(created).toHaveLength(2);
  });

  it('sends the 1 h reminder, and the online variant says the room opens soon', async () => {
    const { svc, created } = build([
      appt('p', 1 * H),
      appt('o', 1 * H, { type: 'ONLINE' }),
    ]);
    await svc.run(NOW);
    const byAppt = (id: string) => created.find((c) => c.appointmentId === id);
    expect(byAppt('p').message).toMatch(
      /in about 1 hour, at 11:00 \(Kigali time\)/,
    );
    expect(byAppt('o').message).toMatch(/room opens soon/);
    expect(byAppt('o').pushParams.variant).toBe('h1_online');
  });

  it('ignores appointments outside the windows, other statuses, and fresh bookings for H24', async () => {
    const { svc, created } = build([
      appt('far', 30 * H),
      appt('mid', 6 * H),
      appt('past', -1 * H),
      appt('cancelled', 1 * H, { status: 'CANCELLED' }),
      appt('fresh', 23 * H, {
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
      }),
    ]);
    expect((await svc.run(NOW)).sent).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('respects opt-out (claimed but silent) and uses the user locale', async () => {
    const { svc, created } = build(
      [appt('a', 1 * H, { patient: { userId: 'fr-pat' } })],
      { optOut: ['doc-a'] },
    );
    await svc.run(NOW);
    expect(created.map((c) => c.userId)).toEqual(['fr-pat']);
    expect(created[0].title).toBe('Rappel de rendez-vous');
    expect(created[0].message).toContain('11:00 (heure de Kigali)');
  });

  it('releases the claim when creation fails so the next run retries', async () => {
    const f = build([appt('a', 1 * H)], { createFails: true });
    expect((await f.svc.run(NOW)).sent).toBe(0);
    expect(f.logs.size).toBe(0);
  });

  it('reads the enable switch', () => {
    expect(remindersEnabled({} as any)).toBe(true);
    expect(
      remindersEnabled({ APPOINTMENT_REMINDERS_ENABLED: 'false' } as any),
    ).toBe(false);
  });

  const M = 60_000;

  it('sends a 10 minute reminder once (en), with the Kigali time, and the online variant says the room is open', async () => {
    const { svc, created, logs } = build([
      appt('p', 10 * M),
      appt('o', 10 * M, { type: 'ONLINE' }),
    ]);
    await svc.run(NOW);
    const byAppt = (id: string) =>
      created.find((c) => c.appointmentId === id && c.userId === `pat-${id}`);
    // real start 08:10Z = 10:10 Kigali
    expect(byAppt('p').message).toBe(
      'Your appointment starts in 10 minutes, at 10:10 (Kigali time)',
    );
    expect(byAppt('o').message).toBe('Your video room is open, join now.');
    expect([...logs].some((k) => k.endsWith('|M10'))).toBe(true);
    // the next ticks (5 and 10 minutes later) send nothing more
    for (const t of [5, 10]) {
      jest.setSystemTime(new Date(NOW.getTime() + t * M));
      expect((await svc.run(new Date())).sent).toBe(0);
    }
  });

  it('fr and rw copy for the 10 minute reminder', async () => {
    const { svc, created } = build(
      [appt('a', 10 * M, { type: 'ONLINE', patient: { userId: 'fr-pat' } })],
      { optOut: ['doc-a'] },
    );
    await svc.run(NOW);
    expect(created[0].message).toBe(
      'Votre salle vidéo est ouverte, rejoignez maintenant.',
    );
    const g = build([appt('b', 10 * M, { patient: { userId: 'fr-p2' } })], {
      optOut: ['doc-b'],
    });
    await g.svc.run(NOW);
    expect(g.created[0].message).toBe(
      'Votre rendez-vous commence dans 10 minutes, à 10:10 (heure de Kigali)',
    );
  });

  it('lead times come from APPOINTMENT_REMINDER_LEADS_MIN (default 1440,60,10)', () => {
    expect(parseReminderLeads(undefined)).toEqual([1440, 60, 10]);
    expect(parseReminderLeads('')).toEqual([1440, 60, 10]);
    expect(parseReminderLeads('15, 60,1440,15,abc,-3,0')).toEqual([
      1440, 60, 15,
    ]);
    expect(parseReminderLeads('nonsense')).toEqual([1440, 60, 10]);
    expect(kindForLead(1440)).toBe('H24');
    expect(kindForLead(60)).toBe('H1');
    expect(kindForLead(15)).toBe('M15');
    expect(reminderGraceMs(undefined)).toBe(90 * M);
    expect(reminderGraceMs('120')).toBe(120 * M);
    expect(reminderGraceMs('1')).toBe(90 * M);
  });

  it('a configured lead list drives the run (only the 10 minute lead here)', async () => {
    const prev = process.env.APPOINTMENT_REMINDER_LEADS_MIN;
    process.env.APPOINTMENT_REMINDER_LEADS_MIN = '10';
    try {
      const { svc, created } = build([appt('h1', 1 * H), appt('m', 10 * M)]);
      await svc.run(NOW);
      expect(created.map((c) => c.appointmentId)).toEqual(['m', 'm']);
    } finally {
      if (prev === undefined) delete process.env.APPOINTMENT_REMINDER_LEADS_MIN;
      else process.env.APPOINTMENT_REMINDER_LEADS_MIN = prev;
    }
  });

  describe('tick-interval independence', () => {
    /** Run ticks every `step` minutes from `from` to `to` (minutes after NOW); returns kinds sent per recipient. */
    async function simulate(
      a: any,
      step: number,
      from: number,
      to: number,
    ): Promise<string[]> {
      const f = build([a]);
      const kinds: string[] = [];
      for (let t = from; t <= to; t += step) {
        const now = new Date(NOW.getTime() + t * M);
        jest.setSystemTime(now);
        const before = f.created.length;
        await f.svc.run(now);
        // one patient notification per sent reminder
        for (const c of f.created.slice(before))
          if (c.userId.startsWith('pat-'))
            kinds.push(`${t}:${c.pushParams.variant}`);
      }
      return kinds;
    }
    // appointment starts 24 h 30 min after NOW (booked long ago), real start = NOW + 1470 min
    const start = (min: number, extra: any = {}) => appt('t', min * M, extra);

    it('5-minute ticks: 24 h, 1 h and 10 min each go out once, close to their lead', async () => {
      const k = await simulate(start(1470), 5, 0, 1500);
      expect(k.map((x) => x.split(':')[1])).toEqual(['h24', 'h1', 'min']);
      const at = k.map((x) => Number(x.split(':')[0]));
      expect(1470 - at[0]).toBe(1440); // exactly at the 24 h boundary
      expect(1470 - at[1]).toBe(60);
      expect(1470 - at[2]).toBe(10);
    });

    it('hourly ticks (:00 only) send each crossed lead once and never after the start', async () => {
      // starts at 10:30 relative: ticks on the hour. 24 h boundary at tick 1 hour earlier etc.
      const k = await simulate(start(1470), 60, 0, 1500);
      const variants = k.map((x) => x.split(':')[1]);
      // tick at 30 min before start catches the 1 h lead (worded in minutes, not "about 1 hour")
      expect(variants).toEqual(['h24', 'min']);
      const last = Number(k[k.length - 1].split(':')[0]);
      expect(last).toBeLessThan(1470); // before the start
      expect(1470 - last).toBe(30);
    });

    it('hourly tick on the hour before an hour-aligned start sends the 1 h reminder once, and 10 min one is not late-sent', async () => {
      const k = await simulate(start(1500), 60, 0, 1560);
      expect(k.map((x) => x.split(':')[1])).toEqual(['h24', 'h1']);
    });

    it('hourly tick with 7 minutes left sends the 10 minute reminder, worded with the real minutes', async () => {
      const f = build([appt('x', 7 * M)]);
      await f.svc.run(NOW);
      expect(f.created.map((c) => c.pushParams.variant)).toEqual([
        'min',
        'min',
      ]);
      expect(f.created[0].pushParams.minutes).toBe(7);
      expect(f.created[0].message).toContain('starts in 7 minutes');
    });

    it('sends only the most imminent crossed lead per run (no stacked reminders)', async () => {
      const f = build([appt('x', 8 * M)]);
      const r = await f.svc.run(NOW);
      expect(r.sent).toBe(2);
      expect([...f.logs].every((k) => k.endsWith('|M10'))).toBe(true);
    });

    it('never reminds once the appointment has started', async () => {
      for (const off of [0, -1, -5, -30]) {
        const f = build([appt('x', off * M)]);
        expect((await f.svc.run(NOW)).sent).toBe(0);
      }
    });

    it('booked late: leads already past at booking are never sent', async () => {
      // booked 30 min before a start that is 20 min away: 24 h and 1 h boundaries were past at booking
      const booked = (startMin: number, bookedMinBefore: number) =>
        appt('b', startMin * M, {
          createdAt: new Date(NOW.getTime() + (startMin - bookedMinBefore) * M),
        });
      // 20 min away, booked 30 min before the start: only the 10 minute lead is still ahead
      let f = build([booked(20, 30)]);
      expect((await f.svc.run(NOW)).sent).toBe(0); // 10 min boundary not yet crossed
      jest.setSystemTime(new Date(NOW.getTime() + 12 * M));
      expect((await f.svc.run(new Date())).sent).toBe(2);
      expect([...f.logs].every((k) => k.endsWith('|M10'))).toBe(true);
      // booked 5 min before the start: no lead at all
      f = build([booked(4, 5)]);
      expect((await f.svc.run(NOW)).sent).toBe(0);
      // booked 3 h ahead (24 h lead past at booking), 50 min away: 1 h lead only
      f = build([booked(50, 180)]);
      expect((await f.svc.run(NOW)).sent).toBe(2);
      expect([...f.logs].every((k) => k.endsWith('|H1'))).toBe(true);
      // booked 2 h before, 5 h... a 24 h reminder is not sent for it
      f = build([booked(110, 120)]);
      expect((await f.svc.run(NOW)).sent).toBe(0);
    });

    it('stale leads are dropped: after a long outage no "tomorrow" reminder 6 h before the start', async () => {
      const f = build([appt('x', 6 * H)]);
      expect((await f.svc.run(NOW)).sent).toBe(0);
    });

    it('the grace is configurable (sparse schedules)', async () => {
      const prev = process.env.APPOINTMENT_REMINDER_GRACE_MIN;
      process.env.APPOINTMENT_REMINDER_GRACE_MIN = '1440';
      try {
        const f = build([appt('x', 6 * H)]);
        expect((await f.svc.run(NOW)).sent).toBe(2);
      } finally {
        if (prev === undefined)
          delete process.env.APPOINTMENT_REMINDER_GRACE_MIN;
        else process.env.APPOINTMENT_REMINDER_GRACE_MIN = prev;
      }
    });

    it('once-only: repeated and overlapping runs send nothing new', async () => {
      const f = build([appt('x', 30 * M)]);
      const [a, b] = await Promise.all([f.svc.run(NOW), f.svc.run(NOW)]);
      expect(a.sent + b.sent).toBe(2);
      expect((await f.svc.run(NOW)).sent).toBe(0);
      jest.setSystemTime(new Date(NOW.getTime() + 5 * M));
      expect((await f.svc.run(new Date())).sent).toBe(0);
    });
  });
});
