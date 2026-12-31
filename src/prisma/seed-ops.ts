/**
 * seed-ops.ts — density for the E surfaces.
 *
 * Two things the demo database cannot currently show:
 *   1. Finance: four invoices, all one patient, so the table and both
 *      breakdowns read as a stub. This adds invoices across the hospital's
 *      patients with a spread of states, covers and encounter types.
 *   2. Branch comparison: the second branch has no orders today, so its column
 *      is all zeroes. This gives it a day's trade.
 *
 * Idempotent: it tops up to a target count instead of stacking on every run.
 */

import { PrismaClient, HospitalBillingStatus, OrderStatus, PaymentMethod, OrderType } from '@prisma/client';

const prisma = new PrismaClient();

const HOSPITAL_ID = '50000000-0000-0000-0000-000000000002'; // CHUK
const TARGET_INVOICES = 30;

function daysAgo(days: number, hour = 10): Date {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, 0, 0, 0);
  return date;
}

async function seedInvoices() {
  const hospital = await prisma.hospital.findUnique({ where: { id: HOSPITAL_ID } });
  if (!hospital) throw new Error('CHUK not found — run the main seed first.');

  const patients = await prisma.patient.findMany({ take: 12, orderBy: { createdAt: 'asc' } });
  if (patients.length === 0) throw new Error('No patients.');

  const existing = await prisma.hospitalInvoice.count({ where: { hospitalId: HOSPITAL_ID } });
  const needed = Math.max(0, TARGET_INVOICES - existing);
  if (needed === 0) {
    console.log(`invoices: already at ${existing}, nothing to add`);
    return 0;
  }

  const statuses: HospitalBillingStatus[] = ['PAID', 'UNPAID', 'INSURANCE_PENDING', 'PARTIAL'];
  const catalogue = [
    { description: 'Consultation', category: 'CONSULTATION', unitCost: 5000 },
    { description: 'Laboratory panel', category: 'LAB', unitCost: 8000 },
    { description: 'Nursing & vitals monitoring', category: 'NURSING', unitCost: 3000 },
    { description: 'Pharmacy dispense', category: 'PHARMACY', unitCost: 6500 },
    { description: 'Daily bed charge — General Ward', category: 'BED', unitCost: 10000 },
  ];

  let created = 0;
  for (let i = 0; i < needed; i += 1) {
    const patient = patients[i % patients.length];
    const status = statuses[i % statuses.length];
    const insurance = i % 3 === 1;

    const lines = [catalogue[i % catalogue.length], catalogue[(i + 2) % catalogue.length]];
    const items = lines.map((line, index) => {
      const quantity = 1 + ((i + index) % 3);
      return {
        description: line.description,
        category: line.category,
        quantity,
        unitCost: line.unitCost,
        subtotal: line.unitCost * quantity,
      };
    });
    const total = items.reduce((sum, item) => sum + item.subtotal, 0);

    await prisma.hospitalInvoice.create({
      data: {
        hospitalId: HOSPITAL_ID,
        patientId: patient.id,
        totalAmount: total,
        paymentStatus: status,
        insuranceCovered: insurance,
        issuedAt: daysAgo(i % 21, 9 + (i % 8)),
        items: { create: items },
      },
    });
    created += 1;
  }

  console.log(`invoices: ${existing} -> ${existing + created}`);
  return created;
}

async function seedSecondBranchTrade() {
  const owner = await prisma.user.findUnique({ where: { email: 'owner1@pharmacy.com' } });
  if (!owner) throw new Error('owner1@pharmacy.com not found.');
  const pharmacy = await prisma.pharmacy.findFirst({ where: { userId: owner.id } });
  if (!pharmacy) throw new Error('owner1 has no pharmacy.');

  const branches = await prisma.branch.findMany({ where: { pharmacyId: pharmacy.id }, orderBy: { createdAt: 'asc' } });
  if (branches.length < 2) {
    console.log('branches: only one branch, skipping second-branch trade');
    return;
  }
  const target = branches[1];

  const start = new Date();
  start.setHours(0, 0, 0, 0);

  const existing = await prisma.order.count({ where: { branchId: target.id, createdAt: { gte: start } } });
  if (existing >= 8) {
    console.log(`branch ${target.name}: already has ${existing} orders today`);
    return;
  }

  const patients = await prisma.patient.findMany({ take: 10, orderBy: { createdAt: 'asc' } });
  const meds = await prisma.medication.findMany({ where: { branchId: target.id }, take: 6 });
  if (patients.length === 0 || meds.length === 0) throw new Error('Need patients and medications on the second branch.');

  const plan: Array<[number, number, OrderStatus]> = [
    [9, 10, 'COMPLETED'],
    [10, 5, 'COMPLETED'],
    [11, 20, 'DELIVERED'],
    [12, 15, 'COMPLETED'],
    [13, 40, 'COMPLETED'],
    [14, 25, 'PENDING'],
    [15, 5, 'PREPARING'],
    [15, 35, 'READY_FOR_PICKUP'],
  ];

  let created = 0;
  for (const [index, [hour, minute, status]] of plan.entries()) {
    const patient = patients[index % patients.length];
    const med = meds[index % meds.length];
    const quantity = 1 + (index % 3);
    const created_at = new Date();
    created_at.setHours(hour, minute, 0, 0);
    if (created_at > new Date()) created_at.setTime(Date.now() - (plan.length - index + 1) * 60_000);

    await prisma.order.create({
      data: {
        patientId: patient.id,
        pharmacyId: pharmacy.id,
        branchId: target.id,
        orderNumber: `ORD-EX${String(index + 1).padStart(3, '0')}`,
        type: index % 2 === 0 ? OrderType.PICKUP : OrderType.DELIVERY,
        status,
        paymentMethod: (['MTN_MOMO', 'CASH', 'CARD', 'AIRTEL_MONEY'] as PaymentMethod[])[index % 4],
        subtotal: med.price * quantity,
        total: med.price * quantity,
        createdAt: created_at,
        updatedAt: created_at,
        orderItems: { create: [{ medicationId: med.id, quantity, price: med.price }] },
      },
    });
    created += 1;
  }

  console.log(`branch ${target.name}: +${created} orders today`);
}

async function main() {
  await seedInvoices();
  await seedSecondBranchTrade();

  const [invoices, statuses] = await Promise.all([
    prisma.hospitalInvoice.count({ where: { hospitalId: HOSPITAL_ID } }),
    prisma.hospitalInvoice.groupBy({ by: ['paymentStatus'], where: { hospitalId: HOSPITAL_ID }, _count: true }),
  ]);
  console.log(JSON.stringify({ invoices, byStatus: statuses.map((s) => `${s.paymentStatus}:${s._count}`) }, null, 1));
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
