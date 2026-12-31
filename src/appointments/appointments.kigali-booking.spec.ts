import { BadRequestException } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';
import { AvailabilityService } from '../doctors/availability/availability.service';

const DOCTOR = '11111111-1111-4111-8111-111111111111';

/** A day 3 days ahead, as 'YYYY-MM-DD' (Kigali calendar day) and its weekday. */
function futureDay() {
  const d = new Date(Date.now() + 3 * 86_400_000);
  return {
    date: d.toISOString().slice(0, 10),
    dow: d.getUTCDay(),
  };
}

function bookingService(
  shift: { startTime: string; endTime: string },
  sameDay: any[] = [],
) {
  const created: any[] = [];
  const tx: any = {
    $executeRaw: jest.fn(async () => 0),
    $queryRaw: jest.fn(async () => []),
    appointment: {
      create: jest.fn(async ({ data }: any) => {
        created.push(data);
        return {
          id: 'a1',
          ...data,
          type: 'IN_PERSON',
          doctor: {
            userId: 'd',
            licenseNumber: 'L',
            user: { hospitalStaff: { firstName: 'A', lastName: 'B' } },
          },
          hospital: { name: 'H', address: 'X' },
          patient: { firstName: 'P', lastName: 'Q' },
        };
      }),
    },
  };
  const prisma: any = {
    patient: {
      findUnique: jest.fn(async () => ({ id: 'pat1', userId: 'pu' })),
    },
    doctor: {
      findUnique: jest.fn(async () => ({
        id: DOCTOR,
        hospitalId: 'h1',
        hospital: { id: 'h1', name: 'H' },
        user: {},
      })),
    },
    doctorSchedule: { findMany: jest.fn(async () => [shift]) },
    appointment: { findMany: jest.fn(async () => sameDay) },
    user: { findUnique: jest.fn(async () => ({ email: '' })) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const notifications: any = {
    create: jest.fn(async () => undefined),
    sendAppointmentConfirmation: jest.fn(async () => undefined),
  };
  const svc = new (AppointmentsService as any)(
    prisma,
    notifications,
    {},
    {},
  ) as AppointmentsService;
  return { svc, created, prisma, notifications };
}

describe('booking: schedules are Kigali wall clock', () => {
  const { date } = futureDay();
  const book = (svc: AppointmentsService, when: string) =>
    svc.book('pu', { doctorId: DOCTOR, date: when, reason: 'x' } as any);

  it('an explicit +02:00 time and a no-offset time both book the 09:00 slot (stored as the wall clock)', async () => {
    for (const when of [
      `${date}T09:00:00+02:00`,
      `${date}T09:00`,
      `${date}T09:00:00.000Z`,
    ]) {
      const { svc, created } = bookingService({
        startTime: '08:00',
        endTime: '12:00',
      });
      await book(svc, when);
      expect(created[0].date.toISOString()).toBe(`${date}T09:00:00.000Z`);
    }
  });

  it('the notification names the time in Kigali time', async () => {
    const { svc, notifications } = bookingService({
      startTime: '08:00',
      endTime: '12:00',
    });
    await book(svc, `${date}T09:00:00+02:00`);
    const msg = notifications.create.mock.calls[0][0].message;
    expect(msg).toContain('09:00 (Kigali time)');
  });

  it('rejects a time outside the shift in Kigali time (07:00 Kigali, even if 09:00 in another zone)', async () => {
    const { svc } = bookingService({ startTime: '08:00', endTime: '12:00' });
    await expect(book(svc, `${date}T07:00:00+02:00`)).rejects.toThrow(
      BadRequestException,
    );
    await expect(book(svc, `${date}T09:00:00+00:00`)).resolves.toBeDefined(); // "+00:00" == legacy "Z"
  });

  it('rejects an unparsable date and a time that already started in real time', async () => {
    const { svc } = bookingService({ startTime: '00:00', endTime: '23:59' });
    await expect(book(svc, 'nonsense')).rejects.toThrow(BadRequestException);
    const now = new Date();
    const ago = new Date(now.getTime() - 3600_000)
      .toISOString()
      .replace('Z', '+00:00');
    await expect(book(svc, ago.replace('+00:00', '+00:00'))).rejects.toThrow(
      BadRequestException,
    );
  });

  it('a booked 09:00 wall-clock appointment makes the slot unavailable and the 09:30 one free', async () => {
    const { dow } = futureDay();
    const prisma: any = {
      doctorSchedule: {
        findMany: jest.fn(async () => [
          { startTime: '08:00', endTime: '10:00' },
        ]),
      },
      appointment: {
        findMany: jest.fn(async ({ where }: any) => {
          // range is the Kigali day in the stored representation
          expect(where.date.gte.toISOString()).toBe(`${date}T00:00:00.000Z`);
          expect(where.date.lte.toISOString()).toBe(`${date}T23:59:59.999Z`);
          return [{ date: new Date(`${date}T09:00:00.000Z`) }];
        }),
      },
    };
    const out: any = await new AvailabilityService(prisma).calculateSlots(
      DOCTOR,
      date,
    );
    expect(prisma.doctorSchedule.findMany).toHaveBeenCalledWith({
      where: { doctorId: DOCTOR, dayOfWeek: dow },
    });
    expect(out.slots).toEqual(['08:00', '08:30', '09:30']);
    expect(out).toMatchObject({
      timeZone: 'Africa/Kigali',
      utcOffset: '+02:00',
    });
  });

  it('slots for an invalid date are empty instead of an error', async () => {
    const out: any = await new AvailabilityService({} as any).calculateSlots(
      DOCTOR,
      'not-a-date',
    );
    expect(out.slots).toEqual([]);
  });
});
