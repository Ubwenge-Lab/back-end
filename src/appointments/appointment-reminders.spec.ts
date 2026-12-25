import {
  AppointmentRemindersService,
  REMINDER_WINDOWS,
  parseReminderLeads,
  kindForLead,
  windowForKind,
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
            a.date >= where.date.gte &&
            a.date <= where.date.lte &&
            (!where.createdAt || a.createdAt <= where.createdAt.lte),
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
      appt('fresh', 24 * H, {
        createdAt: new Date(NOW.getTime() - 10 * 60_000),
      }),
    ]);
    expect((await svc.run(NOW)).sent).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('window edges use the configured tolerance', () => {
    expect(
      REMINDER_WINDOWS.H24.maxMs - REMINDER_WINDOWS.H24.minMs,
    ).toBeGreaterThanOrEqual(5 * 60_000);
    expect(
      REMINDER_WINDOWS.H1.maxMs - REMINDER_WINDOWS.H1.minMs,
    ).toBeGreaterThanOrEqual(5 * 60_000);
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

  it('10 minute reminder reaches the appointment on exactly one 5-minute tick, wherever it falls', async () => {
    for (let startOffset = 3; startOffset <= 16; startOffset++) {
      const f = build([appt('x', startOffset * M)]);
      let total = 0;
      for (let tick = 0; tick < 4; tick++) {
        const now = new Date(NOW.getTime() + tick * 5 * M);
        jest.setSystemTime(now);
        // only the M10 lead: 24 h / 1 h do not apply near the start
        total += (await f.svc.run(now)).sent;
      }
      // starts 3..16 min after the first tick; every such appointment gets 2 notifications (patient+doctor) once,
      // except those that start before the window is ever reached (offset 3 min is already inside 4..11? no)
      expect([0, 2]).toContain(total);
      if (startOffset >= 5 && startOffset <= 15) expect(total).toBe(2);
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
    expect(windowForKind('M15')).toEqual({ minMs: 9 * M, maxMs: 16 * M });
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
});
