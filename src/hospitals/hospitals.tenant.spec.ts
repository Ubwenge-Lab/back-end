import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { HospitalsService } from './hospitals.service';
import { fakePrisma } from '../common/testing/fake-prisma';

function build(extra: Record<string, any[]> = {}) {
  const prisma: any = fakePrisma({
    hospital: [
      { id: 'H1', userId: 'admin1' },
      { id: 'H2', userId: 'admin2' },
    ],
    hospitalStaff: [
      { id: 'S1', userId: 'nurse1', hospitalId: 'H1' },
      { id: 'S2', userId: 'rec1', hospitalId: 'H1' },
    ],
    patient: [
      { id: 'P1', firstName: 'In', lastName: 'Scope' },
      { id: 'P2', firstName: 'Other', lastName: 'Tenant' },
    ],
    hospitalPatientRegistration: [
      { id: 'R1', patientId: 'P1', hospitalId: 'H1' },
      { id: 'R2', patientId: 'P2', hospitalId: 'H2' },
    ],
    doctor: [
      { id: 'D1', userId: 'doc1', hospitalId: 'H1', isAvailable: true },
      { id: 'D2', userId: 'doc2', hospitalId: 'H2', isAvailable: true },
    ],
    ...extra,
  });
  // nursingNote.create must return the relations createNurseNote reads back
  prisma.nursingNote.create = async ({ data }: any) => ({
    id: 'N1',
    ...data,
    staff: { firstName: 'N', lastName: 'Urse' },
    patient: data.patientId ? { firstName: 'X', lastName: 'Y' } : null,
  });
  const svc: any = Object.create(HospitalsService.prototype);
  svc.prisma = prisma;
  return { svc: svc as HospitalsService, prisma };
}

describe('HospitalsService tenant checks', () => {
  describe('createNurseNote', () => {
    const dto = { observationNotes: 'obs' };
    it('rejects a patient from another hospital', async () => {
      const { svc } = build();
      await expect(
        svc.createNurseNote('H1', 'nurse1', { ...dto, patientId: 'P2' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
    it('accepts a patient registered at the hospital', async () => {
      const { svc } = build();
      await expect(
        svc.createNurseNote('H1', 'nurse1', { ...dto, patientId: 'P1' }),
      ).resolves.toMatchObject({ id: 'N1' });
    });
  });

  describe('createWalkIn', () => {
    it('rejects a patient from another hospital', async () => {
      const { svc, prisma } = build();
      await expect(
        svc.createWalkIn('H1', 'rec1', { patientId: 'P2', doctorId: 'D1' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.appointment.rows).toHaveLength(0);
    });
    it('rejects a doctor from another hospital', async () => {
      const { svc, prisma } = build();
      await expect(
        svc.createWalkIn('H1', 'rec1', { patientId: 'P1', doctorId: 'D2' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.appointment.rows).toHaveLength(0);
    });
    it('creates the walk-in for in-scope patient and doctor', async () => {
      const { svc, prisma } = build();
      const res = await svc.createWalkIn('H1', 'rec1', {
        patientId: 'P1',
        doctorId: 'D1',
      });
      expect(res.status).toBe('ARRIVED');
      expect(prisma.appointment.rows[0]).toMatchObject({
        hospitalId: 'H1',
        doctorId: 'D1',
      });
    });
  });

  describe('updateReceptionistAppointment', () => {
    const appts = () => ({
      appointment: [
        { id: 'A1', hospitalId: 'H1', status: 'SCHEDULED' },
        { id: 'A2', hospitalId: 'H1', status: 'COMPLETED' },
        { id: 'A3', hospitalId: 'H1', status: 'ARRIVED' },
        { id: 'A4', hospitalId: 'H2', status: 'SCHEDULED' },
      ],
    });
    it('checks a scheduled patient in', async () => {
      const { svc, prisma } = build(appts());
      await svc.updateReceptionistAppointment('H1', 'rec1', 'A1', {
        status: 'ARRIVED',
      });
      expect(prisma.appointment.rows[0].status).toBe('ARRIVED');
    });
    it('allows cancelling an ARRIVED appointment', async () => {
      const { svc, prisma } = build(appts());
      await svc.updateReceptionistAppointment('H1', 'rec1', 'A3', {
        status: 'CANCELLED',
      });
      expect(prisma.appointment.rows[2].status).toBe('CANCELLED');
    });
    it('rejects statuses outside the allowlist', async () => {
      const { svc, prisma } = build(appts());
      await expect(
        svc.updateReceptionistAppointment('H1', 'rec1', 'A1', {
          status: 'COMPLETED' as any,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.appointment.rows[0].status).toBe('SCHEDULED');
    });
    it('refuses to move a COMPLETED appointment (bad from-state)', async () => {
      const { svc, prisma } = build(appts());
      await expect(
        svc.updateReceptionistAppointment('H1', 'rec1', 'A2', {
          status: 'CANCELLED',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.appointment.rows[1].status).toBe('COMPLETED');
    });
    it('does not touch another hospital appointment', async () => {
      const { svc, prisma } = build(appts());
      await expect(
        svc.updateReceptionistAppointment('H1', 'rec1', 'A4', {
          status: 'CANCELLED',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.appointment.rows[3].status).toBe('SCHEDULED');
    });
  });
});
