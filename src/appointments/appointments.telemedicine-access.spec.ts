import { ForbiddenException } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';

const appt = {
  id: 'a1',
  patientId: 'p1',
  doctorId: 'd1',
  telemedicineDuration: 0,
};

function make() {
  const logs: any[] = [];
  const prisma: any = {
    appointment: { findUnique: async () => appt, update: async () => ({}) },
    patient: {
      findUnique: async ({ where }: any) =>
        where.userId === 'patient-user' ? { id: 'p1' } : { id: 'other-p' },
    },
    doctor: {
      findUnique: async ({ where }: any) =>
        where.userId === 'doctor-user' ? { id: 'd1' } : { id: 'other-d' },
    },
    telemedicineSessionLog: {
      create: async ({ data }: any) => logs.push(data),
      findFirst: async () => null,
    },
  };
  return { svc: new (AppointmentsService as any)(prisma, {}, {}, {}), logs };
}
const dto = { userId: 'spoofed', role: 'DOCTOR', action: 'JOIN' } as any;

describe('consultation session logging identity', () => {
  it('records the token identity, not the body', async () => {
    const { svc, logs } = make();
    await svc.logConsultationSession('a1', dto, 'patient-user', 'PATIENT');
    expect(logs[0]).toMatchObject({ userId: 'patient-user', role: 'PATIENT' });
  });
  it('rejects a patient who does not own the appointment', async () => {
    const { svc } = make();
    await expect(
      svc.logConsultationSession('a1', dto, 'stranger', 'PATIENT'),
    ).rejects.toThrow(ForbiddenException);
  });
  it('rejects a doctor who is not on the appointment', async () => {
    const { svc } = make();
    await expect(
      svc.logConsultationSession('a1', dto, 'stranger', 'DOCTOR'),
    ).rejects.toThrow(ForbiddenException);
  });
  it('rejects other roles', async () => {
    const { svc } = make();
    await expect(
      svc.logConsultationSession('a1', dto, 'x', 'PHARMACIST'),
    ).rejects.toThrow(ForbiddenException);
  });
});
