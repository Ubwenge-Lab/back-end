/**
 * seed-day.ts — a day of activity for evaluating dashboards.
 *
 * Creates, for today only, on the first APPROVED pharmacy:
 *   - 24 orders spread over the day, across every open and settled state,
 *     with a payment method each, so the owner and counter screens have a
 *     queue and a payment mix;
 *   - 8 prescriptions tagged to the branch, so the pharmacist queue is real;
 *   - attendance rows for that branch's staff, so shift state is real.
 *
 * Idempotent by day: re-running replaces today's rows instead of stacking.
 * Dev data only — it never touches another day's orders.
 */

import { PrismaClient, OrderStatus, PaymentMethod, OrderType, PrescriptionStatus, AttendanceStatus } from '@prisma/client';

const prisma = new PrismaClient();

const OPEN_STATES: OrderStatus[] = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'];
const SETTLED: OrderStatus[] = ['COMPLETED', 'DELIVERED'];
const METHODS: PaymentMethod[] = ['MTN_MOMO', 'MTN_MOMO', 'AIRTEL_MONEY', 'CASH', 'CARD', 'INSURANCE'];

function at(hour: number, minute: number): Date {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d;
}

/**
 * An order cannot exist before it was placed, and it must not exist in the
 * future either — a seeded order dated 16:35 at 14:19 sorts above the real
 * queue and shows a negative age.
 */
function notFuture(date: Date, fallbackMinutesAgo: number): Date {
  const now = new Date();
  if (date.getTime() <= now.getTime() - 60_000) return date;
  return new Date(now.getTime() - fallbackMinutesAgo * 60_000);
}

async function main() {
  // Seed the pharmacy behind the demo owner account, so the dashboards we
  // evaluate are the ones those credentials open.
  const demoOwner = await prisma.user.findUnique({ where: { email: 'owner1@pharmacy.com' } });
  const pharmacy = demoOwner
    ? await prisma.pharmacy.findFirst({ where: { userId: demoOwner.id } })
    : null;
  if (!pharmacy) throw new Error('owner1@pharmacy.com has no pharmacy — run the main seed first.');

  const branch = await prisma.branch.findFirst({
    where: { pharmacyId: pharmacy.id },
    orderBy: { createdAt: 'asc' },
  });
  if (!branch) throw new Error('Pharmacy has no branch.');

  const patients = await prisma.patient.findMany({ take: 16, orderBy: { createdAt: 'asc' } });
  if (patients.length === 0) throw new Error('No patients — run the main seed first.');

  const meds = await prisma.medication.findMany({ where: { branchId: branch.id }, take: 8 });
  if (meds.length === 0) throw new Error('No medications on the branch.');

  const staff = await prisma.staff.findMany({ where: { branchId: branch.id }, take: 6 });

  // today's window
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  // replace today's rows only
  const removed = await prisma.order.deleteMany({
    where: { pharmacyId: pharmacy.id, createdAt: { gte: start, lt: end } },
  });
  await prisma.attendance.deleteMany({ where: { branchId: branch.id, clockInTime: { gte: start, lt: end } } });
  await prisma.prescription.deleteMany({ where: { branchId: branch.id, createdAt: { gte: start, lt: end } } });

  const hourPlan: Array<[number, number, OrderStatus]> = [
    [8, 5, 'COMPLETED'],
    [9, 0, 'COMPLETED'],
    [9, 40, 'COMPLETED'],
    [10, 10, 'DELIVERED'],
    [10, 55, 'COMPLETED'],
    [11, 20, 'CANCELLED'],
    [11, 50, 'COMPLETED'],
    [12, 15, 'COMPLETED'],
    [12, 45, 'DELIVERED'],
    [13, 5, 'COMPLETED'],
    [13, 30, 'COMPLETED'],
    [14, 0, 'COMPLETED'],
    [14, 25, 'DELIVERED'],
    [14, 50, 'COMPLETED'],
    [15, 10, 'COMPLETED'],
    [15, 35, 'PENDING'],
    [15, 50, 'PENDING'],
    [16, 0, 'PENDING'],
    [16, 10, 'ACCEPTED'],
    [16, 15, 'ACCEPTED'],
    [16, 20, 'PREPARING'],
    [16, 25, 'PREPARING'],
    [16, 30, 'READY_FOR_PICKUP'],
    [16, 35, 'PENDING'],
  ];

  let created = 0;
  for (const [index, [hour, minute, status]] of hourPlan.entries()) {
    const patient = patients[index % patients.length];
    const medA = meds[index % meds.length];
    const medB = meds[(index + 3) % meds.length];
    const qtyA = 1 + (index % 3);
    const qtyB = 1 + (index % 2);
    const total = medA.price * qtyA + medB.price * qtyB;

    const order = await prisma.order.create({
      data: {
        patientId: patient.id,
        pharmacyId: pharmacy.id,
        branchId: branch.id,
        orderNumber: `ORD-${pharmacy.id.slice(-3).toUpperCase()}${String(index + 1).padStart(3, '0')}`,
        type: index % 3 === 0 ? OrderType.DELIVERY : OrderType.PICKUP,
        status,
        paymentMethod: METHODS[index % METHODS.length],
        subtotal: total,
        total,
        createdAt: notFuture(at(hour, minute), hourPlan.length - index + 1),
        updatedAt: at(Math.min(hour + (SETTLED.includes(status) ? 1 : 0), 17), minute),
        orderItems: {
          create: [
            { medicationId: medA.id, quantity: qtyA, price: medA.price },
            { medicationId: medB.id, quantity: qtyB, price: medB.price },
          ],
        },
      },
    });
    created += 1;
    void order;
  }

  // prescriptions on the branch queue
  const rxStatuses: PrescriptionStatus[] = ['PENDING', 'PENDING', 'PENDING', 'APPROVED', 'APPROVED', 'PENDING', 'APPROVED', 'PENDING'];
  for (let i = 0; i < 8; i += 1) {
    const patient = patients[(i + 4) % patients.length];
    await prisma.prescription.create({
      data: {
        patientId: patient.id,
        branchId: branch.id,
        status: rxStatuses[i],
        fileName: `scan-${2200 + i}.pdf`,
        fileUrl: `https://example.invalid/seed/scan-${2200 + i}.pdf`,
        notes: i === 0 ? 'Scan unreadable — re-upload requested' : undefined,
        createdAt: at(15, 10 + i * 3),
      },
    });
  }

  // attendance: three approved on the floor, one pending, one clocked out
  const attendancePlan: Array<[number, AttendanceStatus, boolean]> = [
    [0, 'APPROVED', false],
    [1, 'APPROVED', false],
    [2, 'PENDING', false],
    [3, 'COMPLETED', true],
  ];
  for (const [index, status, clockedOut] of attendancePlan) {
    const member = staff[index];
    if (!member) continue;
    await prisma.attendance.create({
      data: {
        staffId: member.id,
        branchId: branch.id,
        clockInTime: at(8, index * 10),
        clockOutTime: clockedOut ? at(16, 0) : null,
        status,
        totalHours: clockedOut ? 8 : null,
      },
    });
  }

  const [ordersToday, rx, attendance] = await Promise.all([
    prisma.order.count({ where: { pharmacyId: pharmacy.id, createdAt: { gte: start, lt: end } } }),
    prisma.prescription.count({ where: { branchId: branch.id, createdAt: { gte: start, lt: end } } }),
    prisma.attendance.count({ where: { branchId: branch.id, clockInTime: { gte: start, lt: end } } }),
  ]);

  console.log(JSON.stringify({
    pharmacy: pharmacy.name,
    branch: branch.name,
    removedOrdersToday: removed.count,
    ordersToday,
    prescriptionsToday: rx,
    attendanceToday: attendance,
    created,
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
