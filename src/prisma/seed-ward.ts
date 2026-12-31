/**
 * seed-ward.ts — give the inpatient side something to show.
 *
 * The ward screens (nurse patients, admission record, vitals) were built against
 * an empty table: /inpatient/admissions returned 0 rows, so every screen could
 * only prove its empty state. This seeds a small, plausible ward at CHUK using
 * patients who are already booked there:
 *
 *   4 active admissions, one per ward, each with 3 vitals readings over 3 days.
 *
 * Idempotent: it tops up to 4 active admissions and never duplicates a patient
 * who is already admitted. Safe to re-run.
 */

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const CHUK = '50000000-0000-0000-0000-000000000002'; // Kigali University Teaching Hospital

const WARDS = [
  { wardName: 'Cardiology Ward', bedNumber: 'C-04', reason: 'Chest pain under observation' },
  { wardName: 'General Ward A', bedNumber: 'A-12', reason: 'Pneumonia, IV antibiotics' },
  { wardName: 'Maternity Ward', bedNumber: 'M-03', reason: 'Post-delivery observation' },
  { wardName: 'Surgical Ward', bedNumber: 'S-08', reason: 'Post-operative recovery' },
];

const READING_SETS = [
  [
    { name: 'Blood Pressure', value: '132/86' },
    { name: 'Heart Rate', value: '92' },
    { name: 'Temperature', value: '37.4' },
    { name: 'Oxygen Saturation', value: '96' },
    { name: 'Respiratory Rate', value: '18' },
  ],
  [
    { name: 'Blood Pressure', value: '124/80' },
    { name: 'Heart Rate', value: '84' },
    { name: 'Temperature', value: '36.9' },
    { name: 'Oxygen Saturation', value: '97' },
    { name: 'Respiratory Rate', value: '17' },
  ],
  [
    { name: 'Blood Pressure', value: '118/76' },
    { name: 'Heart Rate', value: '78' },
    { name: 'Temperature', value: '36.7' },
    { name: 'Oxygen Saturation', value: '98' },
    { name: 'Respiratory Rate', value: '16' },
  ],
];

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600 * 1000);

async function main() {
  const hospital = await prisma.hospital.findUnique({ where: { id: CHUK } });
  if (!hospital) throw new Error(`CHUK ${CHUK} not found`);

  const nurse = await prisma.hospitalStaff.findFirst({
    where: { hospitalId: CHUK, user: { role: 'NURSE' } },
    select: { id: true, firstName: true, lastName: true, userId: true },
  });
  if (!nurse) throw new Error('No nurse on staff at CHUK — run the main seed first.');

  const doctor = await prisma.doctor.findFirst({ where: { hospitalId: CHUK }, select: { id: true } });

  const active = await prisma.inpatientAdmission.findMany({
    where: { hospitalId: CHUK, status: 'ACTIVE' },
    select: { patientId: true },
  });
  const admittedIds = new Set(active.map((row) => row.patientId));

  if (active.length >= WARDS.length) {
    console.log(`Ward already has ${active.length} active admissions — nothing to do.`);
    return;
  }

  // Patients already seen at CHUK, so the record has a reason and a doctor behind it.
  const appointments = await prisma.appointment.findMany({
    where: { hospitalId: CHUK },
    select: { patientId: true, reason: true, patient: { select: { firstName: true, lastName: true } } },
    orderBy: { date: 'desc' },
  });

  const candidates: { patientId: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const appointment of appointments) {
    if (!appointment.patientId || seen.has(appointment.patientId) || admittedIds.has(appointment.patientId)) continue;
    seen.add(appointment.patientId);
    candidates.push({
      patientId: appointment.patientId,
      label: `${appointment.patient?.firstName ?? ''} ${appointment.patient?.lastName ?? ''}`.trim(),
    });
  }

  if (candidates.length === 0) {
    console.log('No unadmitted CHUK patients available to admit.');
    return;
  }

  let created = 0;
  for (let index = active.length; index < WARDS.length; index += 1) {
    const candidate = candidates[index - active.length];
    if (!candidate) break;
    const ward = WARDS[index];

    const admission = await prisma.inpatientAdmission.create({
      data: {
        patientId: candidate.patientId,
        hospitalId: CHUK,
        doctorId: doctor?.id ?? null,
        admittedByUserId: nurse.userId,
        admittedByName: `${nurse.firstName} ${nurse.lastName}`,
        admittedByRole: 'NURSE',
        wardName: ward.wardName,
        bedNumber: ward.bedNumber,
        reason: ward.reason,
        status: 'ACTIVE',
        admittedAt: daysAgo(index + 1),
      },
    });

    for (let reading = 0; reading < READING_SETS.length; reading += 1) {
      await prisma.inpatientVitals.create({
        data: {
          admissionId: admission.id,
          recordedById: nurse.id,
          readings: READING_SETS[reading],
          checklist: {},
          nurseNotes: reading === READING_SETS.length - 1 ? 'Stable overnight, afebrile.' : null,
          recordedAt: new Date(Date.now() - (READING_SETS.length - reading) * 8 * 3600 * 1000),
        },
      });
    }

    created += 1;
    console.log(`Admitted ${candidate.label || candidate.patientId} → ${ward.wardName} · ${ward.bedNumber} (+3 vitals)`);
  }

  console.log(`\n${created} admissions created · ${active.length + created} active at CHUK.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
