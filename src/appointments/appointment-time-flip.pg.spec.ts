/**
 * Rehearsal of the APPOINTMENT_TIME_MODE flip on a real Postgres (docs/TIMEZONE.md, "Rehearsal").
 * Skipped unless TIME_FLIP_PG_SPEC_URL points at a SCRATCH database with the migrations applied
 * (host must be localhost). It seeds a few appointments in WALL_AS_UTC, runs the real
 * scripts/redate-appointments.ts (dry run, then apply), switches the mode, checks that list, slots,
 * booking, reminders and the telemedicine window agree, then rolls back.
 */
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import { AppointmentsService } from './appointments.service';
import { AppointmentRemindersService } from './appointment-reminders.service';
import { AvailabilityService } from '../doctors/availability/availability.service';
import { HospitalsService } from '../hospitals/hospitals.service';

const url = process.env.TIME_FLIP_PG_SPEC_URL;
const d = url ? describe : describe.skip;

const DAY = '2030-03-12'; // a Tuesday, far in the future
const H = 3600_000;

d('APPOINTMENT_TIME_MODE flip rehearsal (real Postgres)', () => {
  let prisma: PrismaClient;
  const sfx = randomBytes(4).toString('hex');
  const ids: any = { users: [], appts: [] };
  const savedMode = process.env.APPOINTMENT_TIME_MODE;
  const setMode = (m?: 'TRUE_UTC') => {
    if (m) process.env.APPOINTMENT_TIME_MODE = m;
    else delete process.env.APPOINTMENT_TIME_MODE;
  };
  const notifications: any = {
    create: async () => ({ id: 'n' }),
    sendAppointmentConfirmation: async () => undefined,
  };

  const redate = (...args: string[]) =>
    execFileSync(
      'npx',
      ['ts-node', '--transpile-only', 'scripts/redate-appointments.ts', ...args],
      {
        env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  const stored = async () =>
    Object.fromEntries(
      (
        await prisma.appointment.findMany({
          where: { id: { in: ids.appts } },
          select: { id: true, date: true },
        })
      ).map((a) => [a.id, a.date.toISOString()]),
    );

  const svcs = () => ({
    appts: new (AppointmentsService as any)(
      prisma,
      notifications,
      { emit: () => undefined },
    ) as AppointmentsService,
    hosp: new (HospitalsService as any)(prisma, {}, {}, {}) as HospitalsService,
    slots: new AvailabilityService(prisma as any),
    rem: new AppointmentRemindersService(prisma as any, notifications),
  });

  /** Everything a person or a job would observe, in terms that must not depend on the mode. */
  async function observe() {
    const s = svcs();
    const list = (await s.hosp.getReceptionistAppointments(
      ids.hospital,
      ids.users[0],
      DAY,
    )) as any[];
    const slots = await s.slots.calculateSlots(ids.doctor, DAY);
    const online = ids.appts[1];
    const one: any = await s.appts.findOne(online, 'x', 'SUPER_ADMIN');
    const startOnline = new Date(one.startsAt as string);
    const h1 = await s.rem.findDue(
      'H1',
      new Date(startOnline.getTime() - 1 * H),
    );
    return {
      list: list.map((a) => [a.id, a.startsAt, a.localDate, a.localTime]),
      slots: slots.slots,
      h1Due: h1.map((a) => a.id),
      telemedicine: one.telemedicine,
      onlineLocal: [one.localDate, one.localTime, one.startsAt],
    };
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const mk = (role: any, tag: string) =>
      prisma.user.create({
        data: {
          email: `flip-${tag}-${sfx}@example.test`,
          password: 'x',
          role,
          isVerified: true,
        },
      });
    const [hu, pu, du] = await Promise.all([
      mk('HOSPITAL_ADMIN', 'h'),
      mk('PATIENT', 'p'),
      mk('DOCTOR', 'd'),
    ]);
    ids.users = [hu.id, pu.id, du.id];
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
    await prisma.doctorSchedule.create({
      data: { doctorId: doctor.id, dayOfWeek: 2, startTime: '08:00', endTime: '12:00' },
    });
    const base = {
      patientId: patient.id,
      doctorId: doctor.id,
      hospitalId: hospital.id,
    };
    // WALL_AS_UTC: stored = the Kigali clock written as Z. 09:00, 10:30 (online) and 00:30 Kigali
    // (the one that falls on the previous UTC day once the data is re-dated).
    const a = async (time: string, extra: any = {}) =>
      (
        await prisma.appointment.create({
          data: { ...base, date: new Date(`${DAY}T${time}:00.000Z`), ...extra },
        })
      ).id;
    ids.appts = [
      await a('09:00'),
      await a('10:30', { type: 'ONLINE' }),
      await a('00:30'),
    ];
    setMode(undefined);
  });

  afterAll(async () => {
    if (savedMode === undefined) delete process.env.APPOINTMENT_TIME_MODE;
    else process.env.APPOINTMENT_TIME_MODE = savedMode;
    await prisma.appointmentIdempotencyKey.deleteMany({});
    await prisma.appointment.deleteMany({ where: { doctorId: ids.doctor } });
    await prisma.doctorSchedule.deleteMany({ where: { doctorId: ids.doctor } });
    await prisma.doctor.delete({ where: { id: ids.doctor } });
    await prisma.patient.delete({ where: { id: ids.patient } });
    await prisma.hospital.delete({ where: { id: ids.hospital } });
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
    await prisma.$disconnect();
  });

  it('flip: dry run changes nothing, apply + mode switch keep every view identical, rollback restores', async () => {
    const original = await stored();
    const before = await observe();
    expect(before.list.map((r) => r[3])).toEqual(['00:30', '09:00', '10:30']);
    expect(before.slots).not.toContain('09:00');
    expect(before.slots).not.toContain('10:30');
    expect(before.h1Due).toContain(ids.appts[1]);

    // 1. dry run
    const dry = redate();
    expect(dry).toMatch(/DRY RUN/);
    expect(await stored()).toEqual(original);

    // 2. apply needs the right host
    expect(() =>
      redate('--apply', '--confirm-host=not-this-host'),
    ).toThrow();
    expect(await stored()).toEqual(original);
    // a rollback before any apply is refused (marker says the data is still WALL_AS_UTC)
    expect(redate('--direction', 'to-wall-as-utc')).toMatch(/REFUSED/);
    expect(() =>
      redate('--direction', 'to-wall-as-utc', '--apply', '--confirm-host=localhost'),
    ).toThrow();
    expect(await stored()).toEqual(original);
    redate('--apply', '--confirm-host=localhost');
    // a second apply is refused and moves nothing
    expect(() => redate('--apply', '--confirm-host=localhost')).toThrow();
    const flipped = await stored();
    for (const id of ids.appts) {
      expect(new Date(flipped[id]).getTime()).toBe(
        new Date(original[id]).getTime() - 2 * H,
      );
    }

    // 3. switch the mode: the same times for every consumer
    setMode('TRUE_UTC');
    const after = await observe();
    expect(after).toEqual(before);

    // 4. booking in TRUE_UTC: +02:00 books the Kigali slot; slots reflect it
    const s = svcs();
    const booked: any = await s.appts.book(ids.users[1], {
      doctorId: ids.doctor,
      date: `${DAY}T11:00:00+02:00`,
      reason: 'rehearsal',
      type: 'IN_PERSON',
    } as any);
    expect(booked.appointment).toMatchObject({
      localDate: DAY,
      localTime: '11:00',
      startsAt: `${DAY}T09:00:00.000Z`,
    });
    expect(new Date(booked.appointment.date).toISOString()).toBe(
      `${DAY}T09:00:00.000Z`,
    );
    expect((await s.slots.calculateSlots(ids.doctor, DAY)).slots).not.toContain(
      '11:00',
    );
    // installed betas still send the slot digits with Z: that is still the 11:30 Kigali slot (kept, not shifted)
    const legacy: any = await s.appts.book(ids.users[1], {
      doctorId: ids.doctor,
      date: `${DAY}T11:30:00.000Z`,
      reason: 'legacy',
      type: 'IN_PERSON',
    } as any);
    expect(legacy.appointment).toMatchObject({
      localDate: DAY,
      localTime: '11:30',
      startsAt: `${DAY}T09:30:00.000Z`,
    });
    await prisma.appointment.delete({ where: { id: legacy.appointment.id } });
    ids.appts.push(booked.appointment.id);

    // 5. rollback: script back, mode unset, same observations (plus the new 11:00)
    const withBooking = await observe();
    redate('--direction', 'to-wall-as-utc', '--apply', '--confirm-host=localhost');
    setMode(undefined);
    const restored = await stored();
    for (const id of ids.appts.slice(0, 3)) expect(restored[id]).toBe(original[id]);
    expect(restored[booked.appointment.id]).toBe(`${DAY}T11:00:00.000Z`);
    expect(await observe()).toEqual(withBooking);
    // and the rollback cannot be repeated either
    expect(() =>
      redate('--direction', 'to-wall-as-utc', '--apply', '--confirm-host=localhost'),
    ).toThrow();
  }, 180_000);
});
