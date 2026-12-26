import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { HospitalsService, receptionistDayWindow } from './hospitals.service';

function build(appointments: any[] = []) {
  const prisma: any = {
    hospital: {
      findUnique: jest.fn().mockResolvedValue({ id: 'h1', userId: 'owner' }),
    },
    doctor: { findFirst: jest.fn().mockResolvedValue(null) },
    hospitalStaff: { findFirst: jest.fn().mockResolvedValue(null) },
    appointment: { findMany: jest.fn().mockResolvedValue(appointments) },
  };
  const svc = new (HospitalsService as any)(prisma, {}, {}, {});
  return { svc: svc as HospitalsService, prisma };
}

describe('receptionist appointments by day', () => {
  it('defaults to today (Kigali) when no date is given', async () => {
    const { svc, prisma } = build();
    const out = await svc.getReceptionistAppointments('h1', 'owner');
    expect(out).toEqual([]);
    const where = prisma.appointment.findMany.mock.calls[0][0].where;
    expect(where.hospitalId).toBe('h1');
    const span = where.date.lt.getTime() - where.date.gte.getTime();
    expect(span).toBe(24 * 60 * 60 * 1000);
    const kigaliToday = new Date(Date.now() + 2 * 3_600_000)
      .toISOString()
      .slice(0, 10);
    expect(where.date.gte.toISOString().slice(0, 10)).toBe(kigaliToday);
  });

  it('returns the whole Kigali day that was asked for', async () => {
    const { svc, prisma } = build();
    await svc.getReceptionistAppointments('h1', 'owner', '2026-12-21');
    const where = prisma.appointment.findMany.mock.calls[0][0].where;
    expect(where.date.gte.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(where.date.lt.toISOString()).toBe('2026-12-22T00:00:00.000Z');
  });

  it('rejects a malformed or impossible date with 400', async () => {
    const { svc, prisma } = build();
    await expect(
      svc.getReceptionistAppointments('h1', 'owner', '21-12-2026'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.getReceptionistAppointments('h1', 'owner', '2026-02-30'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.appointment.findMany).not.toHaveBeenCalled();
  });

  it('refuses someone who is not staff of the hospital, before reading appointments', async () => {
    const { svc, prisma } = build();
    prisma.hospital.findUnique.mockResolvedValue({ id: 'h1', userId: 'owner' });
    await expect(
      svc.getReceptionistAppointments('h1', 'stranger', '2026-12-21'),
    ).rejects.toBeDefined();
    expect(prisma.appointment.findMany).not.toHaveBeenCalled();
  });

  it('hands back the day window for a month boundary', () => {
    const { start, end } = receptionistDayWindow('2026-12-31');
    expect(start.toISOString()).toBe('2026-12-31T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('TRUE_UTC: the same Kigali day is the real-instant window (22:00Z the day before)', () => {
    const { start, end } = receptionistDayWindow('2026-12-31', {
      APPOINTMENT_TIME_MODE: 'TRUE_UTC',
    } as NodeJS.ProcessEnv);
    expect(start.toISOString()).toBe('2026-12-30T22:00:00.000Z');
    expect(end.toISOString()).toBe('2026-12-31T22:00:00.000Z');
  });
});
