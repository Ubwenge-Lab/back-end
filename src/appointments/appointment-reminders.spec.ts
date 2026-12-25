import {
  AppointmentRemindersService,
  REMINDER_WINDOWS,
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
});
