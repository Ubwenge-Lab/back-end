import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';

function make(staff: any, patient: any, doctor: any) {
  const prisma: any = {
    hospitalStaff: { findFirst: async () => staff },
    patient: { findUnique: async () => patient },
    doctor: { findUnique: async () => doctor },
  };
  return new (AppointmentsService as any)(prisma, {}, {}, {});
}
const future = new Date(Date.now() + 86_400_000).toISOString();
const dto = { patientId: 'p1', doctorId: 'd1', date: future, reason: 'checkup' };

describe('AppointmentsService.bookForPatient', () => {
  it('rejects a caller who is not hospital staff', async () => {
    await expect(make(null, { userId: 'u' }, {}).bookForPatient('r1', dto)).rejects.toThrow(ForbiddenException);
  });
  it('rejects an unknown patient', async () => {
    await expect(make({ hospitalId: 'h1' }, null, {}).bookForPatient('r1', dto)).rejects.toThrow(NotFoundException);
  });
  it('rejects a doctor from another hospital', async () => {
    const svc = make({ hospitalId: 'h1' }, { userId: 'u' }, { id: 'd1', hospitalId: 'h2' });
    await expect(svc.bookForPatient('r1', dto)).rejects.toThrow(ForbiddenException);
  });
});
