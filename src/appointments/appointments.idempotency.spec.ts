import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppointmentsService } from './appointments.service';
import { AppointmentsController } from './appointments.controller';
import { parseBookingDate } from '../common/time/kigali';
import {
  IDEMPOTENCY_WINDOW_MS,
  fingerprintBody,
} from '../common/idempotency/idempotency.util';

const KEY = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';

// A Monday-ish future slot on the 30 minute grid, inside a 00:00-23:59 shift (local time).
function futureSlot() {
  const d = new Date(Date.now() + 3 * 86_400_000);
  d.setUTCHours(10, 0, 0, 0); // 10:00 Kigali wall clock labelled Z (default storage mode)
  return d;
}
const slot = futureSlot();
const dto: any = {
  doctorId: '11111111-1111-4111-8111-111111111111',
  date: slot.toISOString(),
  reason: 'checkup',
};
const hash = (d: any = dto) =>
  fingerprintBody({ ...d, date: parseBookingDate(d.date).toISOString() });

const created: any = {
  id: 'a1',
  doctorId: dto.doctorId,
  type: 'IN_PERSON',
  doctor: {
    userId: 'docUser',
    licenseNumber: 'L1',
    user: { hospitalStaff: { firstName: 'A', lastName: 'B' } },
  },
  hospital: { name: 'H', address: 'X' },
  patient: { firstName: 'P', lastName: 'Q' },
};

function build(
  o: {
    claim?: any;
    sameDay?: any[];
    txConflicts?: any[];
    createClaimError?: any;
    claimAfterFailure?: any;
  } = {},
) {
  const calls: string[] = [];
  let claimReads = 0;
  const tx: any = {
    appointmentIdempotencyKey: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      create: jest.fn(async () => {
        calls.push('claim');
        if (o.createClaimError) throw o.createClaimError;
      }),
      update: jest.fn(async () => {
        calls.push('claim-update');
      }),
    },
    $executeRaw: jest.fn(async () => {
      calls.push('advisory');
      return 0;
    }),
    $queryRaw: jest.fn(async () => {
      calls.push('lock');
      return o.txConflicts ?? [];
    }),
    appointment: {
      create: jest.fn(async () => {
        calls.push('create');
        return { ...created };
      }),
    },
  };
  const prisma: any = {
    patient: {
      findUnique: jest.fn(async () => ({ id: 'pat1', userId: 'patUser' })),
    },
    doctor: {
      findUnique: jest.fn(async () => ({
        id: dto.doctorId,
        hospitalId: 'h1',
        hospital: { id: 'h1', name: 'H' },
        user: {},
      })),
    },
    doctorSchedule: {
      findMany: jest.fn(async () => [{ startTime: '00:00', endTime: '23:59' }]),
    },
    hospitalStaff: { findFirst: jest.fn(async () => ({ hospitalId: 'h1' })) },
    appointment: {
      findMany: jest.fn(async () => o.sameDay ?? []),
      findUnique: jest.fn(async () => ({ ...created, id: 'orig' })),
    },
    user: { findUnique: jest.fn(async () => ({ email: 'x@y.z' })) },
    appointmentIdempotencyKey: {
      findUnique: jest.fn(async () => {
        claimReads++;
        if (claimReads > 1 && o.claimAfterFailure) return o.claimAfterFailure;
        return o.claim ?? null;
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const notifications: any = {
    sendAppointmentConfirmation: jest.fn(async () => undefined),
    create: jest.fn(async () => undefined),
  };
  const svc = new AppointmentsService(prisma, notifications, {} as any);
  return { svc, prisma, tx, notifications, calls };
}

describe('AppointmentsService.book Idempotency-Key', () => {
  it('replays the original booking for a live claim, creating nothing and notifying nobody', async () => {
    const { svc, prisma, notifications } = build({
      claim: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(),
      },
    });
    const out: any = await svc.book('patUser', dto, { idempotencyKey: KEY });
    expect(out.appointment.id).toBe('orig');
    expect(out.message).toBe('Appointment booked successfully.');
    expect(out.appointment.doctor.licenseNumber).toBeUndefined(); // patient view stays redacted
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
    expect(notifications.sendAppointmentConfirmation).not.toHaveBeenCalled();
  });

  it('same instant written differently still counts as the same body', async () => {
    const { svc, prisma } = build({
      claim: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(),
      },
    });
    const alt = { ...dto, date: slot.toISOString().replace('Z', '+00:00') };
    await svc.book('patUser', alt, { idempotencyKey: KEY });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('422 when the key was used with a different body', async () => {
    const { svc, prisma } = build({
      claim: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(),
      },
    });
    await expect(
      svc.book('patUser', { ...dto, reason: 'other' }, { idempotencyKey: KEY }),
    ).rejects.toThrow(UnprocessableEntityException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('books normally and claims the key inside the transaction, before the slot lock', async () => {
    const { svc, calls, notifications, tx } = build();
    const out: any = await svc.book('patUser', dto, { idempotencyKey: KEY });
    expect(out.appointment.id).toBe('a1');
    expect(calls).toEqual([
      'claim',
      'advisory',
      'lock',
      'create',
      'claim-update',
    ]);
    expect(tx.appointmentIdempotencyKey.create).toHaveBeenCalledWith({
      data: { userId: 'patUser', key: KEY, requestHash: hash() },
    });
    expect(notifications.create).toHaveBeenCalledTimes(1);
    expect(notifications.sendAppointmentConfirmation).toHaveBeenCalledTimes(2);
  });

  it('an expired claim is replaced, not replayed', async () => {
    const { svc, tx } = build({
      claim: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS - 1000),
      },
    });
    const out: any = await svc.book('patUser', dto, { idempotencyKey: KEY });
    expect(out.appointment.id).toBe('a1');
    expect(tx.appointmentIdempotencyKey.deleteMany).toHaveBeenCalled();
  });

  it('a parallel twin that loses the unique race (P2002) returns the winner, with no side effects', async () => {
    const p2002: any = Object.assign(new Error('unique'), {
      code: 'P2002',
      meta: { target: ['userId', 'key'] },
    });
    const { svc, notifications } = build({
      createClaimError: p2002,
      claimAfterFailure: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(),
      },
    });
    const out: any = await svc.book('patUser', dto, { idempotencyKey: KEY });
    expect(out.appointment.id).toBe('orig');
    expect(notifications.create).not.toHaveBeenCalled();
    expect(notifications.sendAppointmentConfirmation).not.toHaveBeenCalled();
  });

  it('a twin that hits the 409 pre-check because the winner just committed returns the winner', async () => {
    const { svc, notifications } = build({
      sameDay: [{ date: slot }],
      claimAfterFailure: {
        requestHash: hash(),
        appointmentId: 'orig',
        createdAt: new Date(),
      },
    });
    const out: any = await svc.book('patUser', dto, { idempotencyKey: KEY });
    expect(out.appointment.id).toBe('orig');
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('a slot taken by someone else is still 409 with a key (and with no key)', async () => {
    const withKey = build({ sameDay: [{ date: slot }] });
    await expect(
      withKey.svc.book('patUser', dto, { idempotencyKey: KEY }),
    ).rejects.toThrow(ConflictException);
    const noKey = build({ sameDay: [{ date: slot }] });
    await expect(noKey.svc.book('patUser', dto)).rejects.toThrow(
      ConflictException,
    );
  });

  it('no key: no claim table is touched', async () => {
    const { svc, prisma, tx } = build();
    await svc.book('patUser', dto);
    expect(prisma.appointmentIdempotencyKey.findUnique).not.toHaveBeenCalled();
    expect(tx.appointmentIdempotencyKey.create).not.toHaveBeenCalled();
  });

  it('book-for-patient claims under the receptionist and keeps the full staff view', async () => {
    const { svc, tx } = build();
    const rdto = { ...dto, patientId: 'pat1' };
    const out: any = await svc.bookForPatient('recUser', rdto, KEY);
    expect(out.appointment.doctor.licenseNumber).toBe('L1');
    expect(tx.appointmentIdempotencyKey.create).toHaveBeenCalledWith({
      data: { userId: 'recUser', key: KEY, requestHash: hash(rdto) },
    });
  });
});

describe('AppointmentsController Idempotency-Key header', () => {
  it('rejects a non-UUID key with 400 and passes a UUID through', () => {
    const service: any = { book: jest.fn(), bookForPatient: jest.fn() };
    const c = new AppointmentsController(service);
    const req = { user: { sub: 'u1' } };
    expect(() => c.book(req, dto, 'nope')).toThrow(BadRequestException);
    expect(() => c.bookForPatient(req, dto, 'nope')).toThrow(
      BadRequestException,
    );
    expect(service.book).not.toHaveBeenCalled();
    c.book(req, dto, KEY);
    expect(service.book).toHaveBeenCalledWith('u1', dto, {
      idempotencyKey: KEY,
    });
    c.bookForPatient(req, dto, KEY);
    expect(service.bookForPatient).toHaveBeenCalledWith('u1', dto, KEY);
    c.book(req, dto);
    expect(service.book).toHaveBeenLastCalledWith('u1', dto, {
      idempotencyKey: undefined,
    });
  });
});
