import 'reflect-metadata';
import { AppointmentsService } from './appointments.service';
import { HospitalsService } from '../hospitals/hospitals.service';
import {
  storedKigaliDay,
  withNestedAppointmentTime,
} from '../common/time/kigali';

/**
 * Every route that returns an appointment time carries the additive fields
 * (startsAt, localDate, localTime, timeZone) in BOTH storage modes. The stored value
 * 2026-12-30T09:00Z is 09:00 Kigali in WALL_AS_UTC and 11:00 Kigali in TRUE_UTC.
 */
const STORED = new Date('2026-12-30T09:00:00.000Z');
const EXPECT = {
  WALL_AS_UTC: {
    startsAt: '2026-12-30T07:00:00.000Z',
    localDate: '2026-12-30',
    localTime: '09:00',
  },
  TRUE_UTC: {
    startsAt: '2026-12-30T09:00:00.000Z',
    localDate: '2026-12-30',
    localTime: '11:00',
  },
} as const;

const base = {
  id: 'a1',
  patientId: 'p1',
  doctorId: 'd1',
  hospitalId: 'h1',
  status: 'SCHEDULED',
  type: 'ONLINE',
  reason: 'r',
  date: STORED,
};

function appts(prisma: any) {
  return new (AppointmentsService as any)(
    prisma,
    { create: jest.fn().mockResolvedValue({}) },
    { emit: jest.fn() },
  ) as AppointmentsService;
}

describe.each(['WALL_AS_UTC', 'TRUE_UTC'] as const)(
  'appointment time fields on every route (%s)',
  (mode) => {
    const saved = process.env.APPOINTMENT_TIME_MODE;
    beforeEach(() => {
      process.env.APPOINTMENT_TIME_MODE = mode;
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.APPOINTMENT_TIME_MODE;
      else process.env.APPOINTMENT_TIME_MODE = saved;
    });
    const want = { timeZone: 'Africa/Kigali', ...EXPECT[mode] };

    it('PATCH /appointments/:id/status keeps the row and adds the fields', async () => {
      const row = {
        ...base,
        patient: {},
        doctor: { user: {} },
        hospital: {},
      };
      const prisma: any = {
        appointment: {
          findUnique: async () => row,
          update: async () => ({ ...row, status: 'COMPLETED' }),
        },
      };
      const out: any = await appts(prisma).updateStatus(
        'a1',
        'u',
        'SUPER_ADMIN',
        { status: 'COMPLETED' } as any,
      );
      expect(out).toMatchObject({ status: 'COMPLETED', date: STORED, ...want });
    });

    it('PATCH /appointments/:id/cancel', async () => {
      const row = { ...base, patient: {}, doctor: { user: {} }, hospital: {} };
      const prisma: any = {
        patient: { findUnique: async () => ({ id: 'p1' }) },
        appointment: {
          findUnique: async () => row,
          update: async () => ({ ...row, status: 'CANCELLED' }),
        },
      };
      const out: any = await appts(prisma).cancel('a1', 'u');
      expect(out).toMatchObject({ status: 'CANCELLED', date: STORED, ...want });
    });

    it('PUT /appointments/:id/check-in', async () => {
      const prisma: any = {
        hospitalStaff: { findFirst: async () => ({ id: 's' }) },
        appointment: {
          findUnique: async () => base,
          update: async () => ({
            ...base,
            status: 'ARRIVED',
            patient: { firstName: 'A', lastName: 'B' },
            doctor: { userId: 'du' },
            hospital: {},
          }),
        },
      };
      const out: any = await appts(prisma).checkIn('a1', 'u');
      expect(out).toMatchObject({ status: 'ARRIVED', date: STORED, ...want });
    });

    it('triage returns the fields too', async () => {
      const updated = {
        ...base,
        status: 'READY_FOR_DOCTOR',
        patient: { firstName: 'A', lastName: 'B' },
        doctor: { userId: 'du' },
        hospital: {},
        triageVitals: {},
      };
      const tx: any = {
        appointment: { update: jest.fn().mockResolvedValue(updated) },
        triageVitals: { create: jest.fn() },
      };
      const prisma: any = {
        hospitalStaff: { findFirst: async () => ({ id: 's' }) },
        appointment: {
          findUnique: async () => ({
            ...base,
            status: 'ARRIVED',
            triageVitals: null,
          }),
        },
        $transaction: async (fn: any) => fn(tx),
      };
      const out: any = await appts(prisma).recordTriage('a1', 'u', {} as any);
      expect(out).toMatchObject({ date: STORED, ...want });
    });

    it('GET /appointments/:id/patient-chart carries an appointment block', async () => {
      const prisma: any = {
        doctor: { findUnique: async () => ({ id: 'd1', hospitalId: 'h1' }) },
        appointment: {
          findUnique: async () => base,
          findMany: async () => [],
        },
        prescription: { findMany: async () => [] },
      };
      const out: any = await appts(prisma).getDoctorPatientChart('a1', 'u');
      expect(out.appointment).toMatchObject({
        id: 'a1',
        date: STORED,
        ...want,
      });
      // existing keys untouched
      expect(Object.keys(out)).toEqual(
        expect.arrayContaining([
          'last5Vitals',
          'recentDiagnoses',
          'activePrescriptions',
        ]),
      );
    });

    it('GET /appointments/:id/telemedicine-room carries the fields', async () => {
      const prisma: any = {
        appointment: {
          findUnique: async () => ({
            ...base,
            triageVitals: null,
            patient: { firstName: 'P', lastName: 'Q' },
            doctor: { user: { hospitalStaff: null } },
          }),
        },
        patient: { findUnique: async () => ({ id: 'p1' }) },
      };
      const out: any = await appts(prisma).getTelemedicineRoom(
        'a1',
        'u',
        'PATIENT',
      );
      expect(out).toMatchObject({ appointmentId: 'a1', ...want });
      expect(out.window).toBeDefined();
    });

    it('GET and PATCH receptionist appointments', async () => {
      const row = {
        ...base,
        patient: { firstName: 'A', lastName: 'B', phone: null },
        doctor: { firstName: 'D', lastName: 'R', specialization: 'GP' },
      };
      const prisma: any = {
        hospital: {
          findUnique: async () => ({ id: 'h1', userId: 'owner' }),
        },
        appointment: {
          findMany: async () => [row],
          findFirst: async () => row,
          updateMany: async () => ({ count: 1 }),
        },
      };
      const svc: any = new (HospitalsService as any)(prisma, {}, {}, {});
      const list = await svc.getReceptionistAppointments('h1', 'owner');
      expect(list[0]).toMatchObject({ scheduledAt: STORED, ...want });
      const patched = await svc.updateReceptionistAppointment(
        'h1',
        'owner',
        'a1',
        { status: 'ARRIVED' },
      );
      expect(patched).toMatchObject({ date: STORED, ...want });
    });

    it('receptionist reschedule: +02:00 means the same Kigali slot in both modes', async () => {
      const prisma: any = {
        hospital: {
          findUnique: async () => ({ id: 'h1', userId: 'owner' }),
        },
        appointment: {
          findFirst: async () => base,
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const svc: any = new (HospitalsService as any)(prisma, {}, {}, {});
      await svc.updateReceptionistAppointment('h1', 'owner', 'a1', {
        scheduledAt: '2026-12-30T09:00:00+02:00',
      });
      const stored: Date = prisma.appointment.updateMany.mock.calls[0][0].data.date;
      expect(stored.toISOString()).toBe(
        mode === 'WALL_AS_UTC'
          ? '2026-12-30T09:00:00.000Z'
          : '2026-12-30T07:00:00.000Z',
      );
    });

    it('receptionist queue carries the fields and counts "today" in Kigali', async () => {
      const prisma: any = {
        hospital: {
          findUnique: async () => ({ id: 'h1', userId: 'owner' }),
        },
        appointment: {
          findMany: jest.fn().mockResolvedValue([
            {
              ...base,
              patient: { firstName: 'A', lastName: 'B' },
              doctor: { firstName: 'D', lastName: 'R', specialization: 'GP' },
            },
          ]),
        },
      };
      const svc: any = new (HospitalsService as any)(prisma, {}, {}, {});
      const q = await svc.getReceptionistQueue('h1', 'owner');
      expect(q[0]).toMatchObject(want);
      const w = prisma.appointment.findMany.mock.calls[0][0].where.date;
      expect(w.lt.getTime() - w.gte.getTime()).toBe(86_400_000);
    });

    it('nested appointment (diagnostics, lab, invoices) helper', () => {
      const out: any = withNestedAppointmentTime({
        id: 'x',
        appointment: { id: 'a1', date: STORED },
      });
      expect(out.appointment).toMatchObject({ date: STORED, ...want });
      expect(withNestedAppointmentTime({ id: 'x', appointment: null })).toEqual({
        id: 'x',
        appointment: null,
      });
    });

    it('storedKigaliDay is the Kigali day as stored values', () => {
      // 2026-12-30 23:30 UTC is already 31 Dec 01:30 in Kigali
      const { start } = storedKigaliDay(new Date('2026-12-30T23:30:00Z'));
      expect(start.toISOString()).toBe(
        mode === 'WALL_AS_UTC'
          ? '2026-12-31T00:00:00.000Z'
          : '2026-12-30T22:00:00.000Z',
      );
    });
  },
);
