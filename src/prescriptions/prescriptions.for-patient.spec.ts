import { NotFoundException } from '@nestjs/common';
import { PrescriptionsService } from './prescriptions.service';
import { fakePrisma } from '../common/testing/fake-prisma';

function build() {
  const prisma: any = fakePrisma({
    doctor: [
      { id: 'D1', userId: 'doc1', hospitalId: 'H1' },
      { id: 'D2', userId: 'doc2', hospitalId: 'H2' },
    ],
    hospitalStaff: [{ id: 'S1', userId: 'nurse1', hospitalId: 'H1' }],
    hospital: [{ id: 'H1', userId: 'admin1' }],
    hospitalPatientRegistration: [
      { id: 'R1', patientId: 'P1', hospitalId: 'H1' },
    ],
    appointment: [{ id: 'A1', patientId: 'P3', hospitalId: 'H1' }],
    inpatientAdmission: [{ id: 'I1', patientId: 'P4', hospitalId: 'H1' }],
    prescription: [
      { id: 'RX1', patientId: 'P1', hospitalId: 'H1' },
      { id: 'RX2', patientId: 'P1', hospitalId: 'H2' },
    ],
  });
  const svc: any = Object.create(PrescriptionsService.prototype);
  svc.prisma = prisma;
  return svc as PrescriptionsService;
}

describe('PrescriptionsService.findByPatientId tenant scope', () => {
  it.each([
    ['registration', 'P1'],
    ['appointment', 'P3'],
    ['admission', 'P4'],
  ])('allows a doctor of the hospital via %s', async (_n, pid) => {
    await expect(build().findByPatientId(pid, 'doc1')).resolves.toBeDefined();
  });

  it('returns only prescriptions of the caller hospital', async () => {
    const res: any[] = await build().findByPatientId('P1', 'nurse1');
    expect(res.map((r) => r.id)).toEqual(['RX1']);
  });

  it('hospital admin resolved via owned hospital', async () => {
    await expect(build().findByPatientId('P1', 'admin1')).resolves.toBeDefined();
  });

  it('404s for a doctor of another hospital (same as missing)', async () => {
    const svc = build();
    await expect(svc.findByPatientId('P1', 'doc2')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(svc.findByPatientId('nope', 'doc2')).rejects.toThrow(
      'Patient nope not found',
    );
  });

  it('404s for a caller with no hospital', async () => {
    await expect(build().findByPatientId('P1', 'stranger')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
