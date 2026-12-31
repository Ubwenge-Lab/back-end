/**
 * Real-Postgres check of doctor removal. Skipped unless DOCTOR_REMOVAL_PG_SPEC_URL points at a
 * SCRATCH localhost database with the migrations applied (`prisma migrate deploy`).
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'crypto';
import { DoctorsService } from './doctors.service';

const url = process.env.DOCTOR_REMOVAL_PG_SPEC_URL;
const d = url && /localhost|127\.0\.0\.1/.test(url) ? describe : describe.skip;

d('doctor removal (real Postgres)', () => {
  let prisma: PrismaClient;
  const sfx = randomBytes(4).toString('hex');
  const ids: any = {};
  const sent: any[] = [];
  const logged: any[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const mk = (role: any, tag: string) =>
      prisma.user.create({
        data: {
          email: `rm-${tag}-${sfx}@example.test`,
          password: randomBytes(12).toString('hex'),
          role,
          isVerified: true,
        },
      });
    const [hu, pu, du] = await Promise.all([
      mk('HOSPITAL_ADMIN', 'h'),
      mk('PATIENT', 'p'),
      mk('DOCTOR', 'd'),
    ]);
    Object.assign(ids, { hu: hu.id, pu: pu.id, du: du.id });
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
    await prisma.hospitalStaff.create({
      data: {
        userId: du.id,
        hospitalId: hospital.id,
        firstName: 'D',
        lastName: 'R',
        phone: '1',
      },
    });
    await prisma.authSession.create({
      data: {
        userId: du.id,
        refreshHash: randomBytes(16).toString('hex'),
        expiresAt: new Date(Date.now() + 3600_000),
      } as any,
    });
    const base = {
      patientId: patient.id,
      doctorId: doctor.id,
      hospitalId: hospital.id,
    };
    const day = 24 * 3600_000;
    ids.future = (
      await prisma.appointment.create({
        data: { ...base, date: new Date(Date.now() + 5 * day) },
      })
    ).id;
    ids.past = (
      await prisma.appointment.create({
        data: {
          ...base,
          date: new Date(Date.now() - 5 * day),
          status: 'COMPLETED',
        },
      })
    ).id;
    ids.rx = (
      await prisma.prescription.create({
        data: {
          patientId: patient.id,
          doctorId: doctor.id,
          hospitalId: hospital.id,
        } as any,
      })
    ).id;
    ids.log = (
      await prisma.medicalRecordLog.create({
        data: {
          doctorId: doctor.id,
          patientId: patient.id,
          accessType: 'TREAT_DOCTOR',
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.medicalRecordLog.deleteMany({
      where: { patientId: ids.patient },
    });
    await prisma.prescription.deleteMany({ where: { patientId: ids.patient } });
    await prisma.appointment.deleteMany({ where: { patientId: ids.patient } });
    await prisma.doctor.deleteMany({ where: { id: ids.doctor } });
    await prisma.patient.deleteMany({ where: { id: ids.patient } });
    await prisma.hospital.deleteMany({ where: { id: ids.hospital } });
    await prisma.user.deleteMany({
      where: { id: { in: [ids.hu, ids.pu, ids.du] } },
    });
    await prisma.$disconnect();
  });

  it('keeps clinical records, cancels the future visit, revokes the account', async () => {
    const svc = new DoctorsService(
      prisma as any,
      { create: async (n: any) => sent.push(n) } as any,
      { log: async (l: any) => logged.push(l) } as any,
    );
    const before = await prisma.user.findUnique({ where: { id: ids.du } });
    const res = await svc.remove(ids.hu, ids.doctor);
    expect(res.cancelledAppointments).toBe(1);

    expect(
      (await prisma.appointment.findUnique({ where: { id: ids.future } }))!
        .status,
    ).toBe('CANCELLED');
    expect(
      (await prisma.appointment.findUnique({ where: { id: ids.past } }))!
        .status,
    ).toBe('COMPLETED');
    expect(
      await prisma.doctor.findUnique({ where: { id: ids.doctor } }),
    ).not.toBeNull();
    expect(
      await prisma.prescription.findUnique({ where: { id: ids.rx } }),
    ).not.toBeNull();
    expect(
      await prisma.medicalRecordLog.findUnique({ where: { id: ids.log } }),
    ).not.toBeNull();

    const u = await prisma.user.findUnique({ where: { id: ids.du } });
    expect(u!.isActive).toBe(false);
    expect(u!.tokenVersion).toBe(before!.tokenVersion + 1);
    expect(await prisma.authSession.count({ where: { userId: ids.du } })).toBe(
      0,
    );
    expect(
      (await prisma.hospitalStaff.findUnique({ where: { userId: ids.du } }))!
        .status,
    ).toBe('INACTIVE');
    expect(sent.some((n) => n.userId === ids.pu)).toBe(true);
    expect(logged[0].action).toBe('DOCTOR_REMOVED');
  });
});
