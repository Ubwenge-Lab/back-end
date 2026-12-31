/**
 * Real-Postgres check of the reminder query and its idempotency. Skipped unless
 * REMINDERS_PG_SPEC_URL points at a SCRATCH database with the migrations applied.
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { AppointmentRemindersService } from './appointment-reminders.service';

const url = process.env.REMINDERS_PG_SPEC_URL;
const d = url ? describe : describe.skip;

d('appointment reminders (real Postgres)', () => {
  let prisma: PrismaClient;
  const sfx = randomBytes(4).toString('hex');
  const ids: {
    users: string[];
    appts: string[];
    hospital?: string;
    patient?: string;
    doctor?: string;
  } = { users: [], appts: [] };
  const NOW = new Date('2026-12-26T08:00:00.000Z');
  const H = 3600_000;
  const sent: any[] = [];
  const notifications: any = {
    create: async (n: any) => {
      sent.push(n);
      return { id: 'n' };
    },
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const mk = (role: any, tag: string, extra: any = {}) =>
      prisma.user.create({
        data: {
          email: `rem-${tag}-${sfx}@example.test`,
          password: 'x',
          role,
          isVerified: true,
          ...extra,
        },
      });
    const [hu, pu, du, ou] = await Promise.all([
      mk('HOSPITAL_ADMIN', 'h'),
      mk('PATIENT', 'p', { locale: 'rw' }),
      mk('DOCTOR', 'd'),
      mk('PATIENT', 'o'),
    ]);
    ids.users = [hu.id, pu.id, du.id, ou.id];
    const hospital = await prisma.hospital.create({
      data: {
        userId: hu.id,
        name: `H ${sfx}`,
        address: 'a',
        phone: '1',
        licenseNumber: `L${sfx}`,
      },
    });
    ids.hospital = hospital.id;
    const patient = await prisma.patient.create({
      data: { userId: pu.id, firstName: 'P', lastName: 'T', phone: '1' },
    });
    ids.patient = patient.id;
    const doctor = await prisma.doctor.create({
      data: {
        userId: du.id,
        hospitalId: hospital.id,
        specialization: 's',
        licenseNumber: `D${sfx}`,
      },
    });
    ids.doctor = doctor.id;
    const base = {
      patientId: patient.id,
      doctorId: doctor.id,
      hospitalId: hospital.id,
      createdAt: new Date(NOW.getTime() - 72 * H),
    };
    const a = async (inMs: number, extra: any = {}) =>
      (
        await prisma.appointment.create({
          data: {
            ...base, // stored as the Kigali wall clock labelled Z (default mode): real start + 2 h
            date: new Date(NOW.getTime() + inMs + 2 * H),
            ...extra,
          },
        })
      ).id;
    ids.appts = [
      await a(24 * H),
      await a(1 * H, { type: 'ONLINE' }),
      await a(6 * H),
      await a(1 * H, { status: 'CANCELLED' }),
      await a(10 * 60_000, { type: 'ONLINE' }),
    ];
  });

  afterAll(async () => {
    await prisma.appointment.deleteMany({ where: { id: { in: ids.appts } } });
    if (ids.doctor) await prisma.doctor.delete({ where: { id: ids.doctor } });
    if (ids.patient)
      await prisma.patient.delete({ where: { id: ids.patient } });
    if (ids.hospital)
      await prisma.hospital.delete({ where: { id: ids.hospital } });
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
    await prisma.$disconnect();
  });

  it('finds exactly the due appointments and is idempotent across runs and instances', async () => {
    const svc = new AppointmentRemindersService(prisma as any, notifications);
    const svc2 = new AppointmentRemindersService(prisma as any, notifications);
    expect((await svc.findDue('H24', NOW)).map((x) => x.id)).toEqual([
      ids.appts[0],
    ]);
    expect((await svc.findDue('H1', NOW)).map((x) => x.id)).toEqual([
      ids.appts[1],
    ]);

    expect((await svc.findDue('M10', NOW)).map((x) => x.id)).toEqual([
      ids.appts[4],
    ]);

    const [r1, r2] = await Promise.all([svc.run(NOW), svc2.run(NOW)]);
    expect(r1.sent + r2.sent).toBe(6); // 3 appointments x (patient + doctor), claimed once
    expect(sent.map((s) => s.appointmentId).sort()).toEqual(
      [
        ids.appts[0],
        ids.appts[0],
        ids.appts[1],
        ids.appts[1],
        ids.appts[4],
        ids.appts[4],
      ].sort(),
    );
    const patientMsg = sent.find(
      (s) => s.userId === ids.users[1] && s.appointmentId === ids.appts[1],
    );
    expect(patientMsg.message).toMatch(/Icyumba|videwo/); // rw locale, online variant
    const tenMin = sent.find(
      (s) => s.userId === ids.users[1] && s.appointmentId === ids.appts[4],
    );
    expect(tenMin.message).toMatch(/Icyumba cya videwo/); // 10 minute reminder, online, rw

    expect((await svc.run(new Date(NOW.getTime() + 5 * 60_000))).sent).toBe(0);
    expect(
      await prisma.reminderLog.count({
        where: { appointmentId: { in: ids.appts } },
      }),
    ).toBe(6);
    // the 10 minute reminder is logged under its own kind, so it never blocks or repeats the others
    expect(
      await prisma.reminderLog.count({
        where: { appointmentId: ids.appts[4], kind: 'M10' },
      }),
    ).toBe(2);
  });

  it('deleting an appointment removes its reminder log rows', async () => {
    const id = ids.appts[2];
    await prisma.reminderLog.create({
      data: { appointmentId: id, userId: ids.users[1], kind: 'H1' },
    });
    await prisma.appointment.delete({ where: { id } });
    expect(
      await prisma.reminderLog.count({ where: { appointmentId: id } }),
    ).toBe(0);
    ids.appts.splice(2, 1);
  });
});
