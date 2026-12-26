import { ForbiddenException } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';
import { telemedicineRoomName } from './telemedicine-room.util';

const appt = {
  id: '11111111-2222-4333-8444-555555555555',
  patientId: 'p1',
  doctorId: 'd1',
  hospitalId: 'A',
  date: new Date('2026-12-28T09:00:00Z'),
  type: 'TELEMEDICINE',
  reason: 'r',
  triageVitals: null,
  patient: { firstName: 'P', lastName: 'Q' },
  doctor: { user: { hospitalStaff: null } },
};

function make() {
  const prisma: any = {
    appointment: { findUnique: async () => appt },
    hospital: {
      findFirst: async ({ where }: any) =>
        where.userId === 'admin-a'
          ? { id: 'A' }
          : where.userId === 'admin-b'
            ? { id: 'B' }
            : null,
    },
    patient: { findUnique: async () => ({ id: 'p1' }) },
    doctor: { findUnique: async () => ({ id: 'd1' }) },
  };
  return new (AppointmentsService as any)(prisma, {}, {}, {});
}

describe('appointment reads are scoped to the hospital', () => {
  it('own hospital admin can read the appointment and the room', async () => {
    const svc = make();
    await expect(
      svc.findOne(appt.id, 'admin-a', 'HOSPITAL_ADMIN'),
    ).resolves.toBeDefined();
    await expect(
      svc.getTelemedicineRoom(appt.id, 'admin-a', 'HOSPITAL_ADMIN'),
    ).resolves.toMatchObject({ appointmentId: appt.id });
  });

  it('another hospital admin gets 403 on the appointment and the room', async () => {
    const svc = make();
    await expect(
      svc.findOne(appt.id, 'admin-b', 'HOSPITAL_ADMIN'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      svc.getTelemedicineRoom(appt.id, 'admin-b', 'HOSPITAL_ADMIN'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('super admin, and the appointment patient and doctor, keep access', async () => {
    const svc = make();
    await expect(
      svc.findOne(appt.id, 'su', 'SUPER_ADMIN'),
    ).resolves.toBeDefined();
    await expect(svc.findOne(appt.id, 'u', 'PATIENT')).resolves.toBeDefined();
    await expect(svc.findOne(appt.id, 'u', 'DOCTOR')).resolves.toBeDefined();
  });

  it('room name is derived, stable, not the appointment id, and matches the url', async () => {
    const svc = make();
    const room = await svc.getTelemedicineRoom(appt.id, 'u', 'PATIENT');
    expect(room.roomName).toBe(telemedicineRoomName(appt.id));
    expect(room.roomName).not.toContain(appt.id);
    expect(room.jitsiUrl).toBe(`https://meet.jit.si/${room.roomName}`);
    expect(telemedicineRoomName('other')).not.toBe(room.roomName);
  });

  it('room name changes with ROOM_NAME_SECRET', () => {
    const before = telemedicineRoomName('x');
    process.env.ROOM_NAME_SECRET = 'a-different-secret-value-123';
    const after = telemedicineRoomName('x');
    delete process.env.ROOM_NAME_SECRET;
    expect(after).not.toBe(before);
  });
});
