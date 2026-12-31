// Hospital consult billing: insurance claim creation + mock checkout session.
// All records are prefixed TEST_BILL_ / test_bill_ and removed in afterAll.

import { toKigaliIso } from '../src/common/time/kigali';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { JwtService } from '@nestjs/jwt';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { UserRole } from '@prisma/client';

describe('Hospital billing: claims + checkout session (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication<App>;
  let prisma: PrismaService;
  let jwt: JwtService;

  let hospital: any;
  let otherHospital: any;
  let doctorUser: any;
  let doctor: any;
  let receptionistUser: any;
  let nurseUser: any;
  let otherReceptionistUser: any;
  const patients: Record<string, { user: any; patient: any; token: string }> = {};
  let doctorToken: string;
  let receptionistToken: string;
  let otherReceptionistToken: string;
  let nurseToken: string;
  let adminToken: string;

  async function cleanup() {
    const hospitalWhere = { hospital: { name: { startsWith: 'TEST_BILL_' } } };
    await prisma.hospitalPayment.deleteMany({ where: { invoice: hospitalWhere } });
    await prisma.invoice.deleteMany({ where: hospitalWhere });
    await prisma.hospitalInvoice.deleteMany({ where: hospitalWhere });
    await prisma.appointment.deleteMany({ where: hospitalWhere });
    await prisma.patient.deleteMany({ where: { user: { email: { startsWith: 'test_bill_' } } } });
    await prisma.hospitalStaff.deleteMany({ where: hospitalWhere });
    await prisma.doctorSchedule.deleteMany({ where: { doctor: hospitalWhere } });
    await prisma.doctor.deleteMany({ where: hospitalWhere });
    await prisma.hospital.deleteMany({ where: { name: { startsWith: 'TEST_BILL_' } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'test_bill_' } } });
  }

  const mkUser = (key: string, role: UserRole) =>
    prisma.user.create({
      data: { email: `test_bill_${key}@x.com`, password: 'hashedpassword', role, isVerified: true },
    });

  async function mkPatient(key: string, insured: boolean) {
    const user = await mkUser(key, UserRole.PATIENT);
    const patient = await prisma.patient.create({
      data: {
        userId: user.id,
        firstName: 'Bill',
        lastName: key,
        phone: `+2507880${Math.floor(10000 + Math.random() * 89999)}`,
        ...(insured
          ? { insuranceProvider: 'RSSB', insuranceMemberId: `MEM-${key}`, insuranceCoverage: 80 }
          : { insuranceCoverage: 0 }),
      },
    });
    patients[key] = { user, patient, token: jwt.sign({ sub: user.id, role: user.role }) };
  }

  let counter = 1;
  async function runConsult(patientKey: string) {
    const server = app.getHttpServer();
    // Each call needs its own slot: shift by whole days.
    const date = new Date(Math.ceil((Date.now() + 60 * 60 * 1000) / (30 * 60 * 1000)) * 30 * 60 * 1000);
    date.setDate(date.getDate() + counter++);
    const book = await request(server)
      .post('/appointments/book')
      .set('Authorization', `Bearer ${patients[patientKey].token}`)
      .send({ doctorId: doctor.id, date: toKigaliIso(date), reason: 'billing e2e', type: 'IN_PERSON' })
      .expect(201);
    const id = book.body.appointment.id;
    await request(server).put(`/appointments/${id}/check-in`).set('Authorization', `Bearer ${receptionistToken}`).expect(200);
    await request(server)
      .post(`/appointments/${id}/triage`)
      .set('Authorization', `Bearer ${nurseToken}`)
      .send({ bloodPressure: '120/80', temperature: 37, weight: 70, heartRate: 70, oxygenSaturation: 98 })
      .expect(201);
    const consult = await request(server)
      .post(`/appointments/${id}/consult`)
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({
        diagnosisSummary: 'Test dx',
        doctorRecommendations: 'Rest',
        items: [
          { description: 'Consultation fee', quantity: 1, unitCost: 10000 },
          { description: 'ECG', quantity: 1, unitCost: 5000 },
        ],
      })
      .expect(200);
    return { appointmentId: id, invoice: consult.body.invoice };
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();

    const adminUser = await mkUser('admin', UserRole.HOSPITAL_ADMIN);
    hospital = await prisma.hospital.create({
      data: { userId: adminUser.id, name: 'TEST_BILL_Hospital', address: 'KG 7 Ave', phone: '+250788000501' },
    });
    const otherAdmin = await mkUser('admin2', UserRole.HOSPITAL_ADMIN);
    otherHospital = await prisma.hospital.create({
      data: { userId: otherAdmin.id, name: 'TEST_BILL_Other', address: 'KG 8 Ave', phone: '+250788000502' },
    });

    doctorUser = await mkUser('doctor', UserRole.DOCTOR);
    doctor = await prisma.doctor.create({
      data: {
        user: { connect: { id: doctorUser.id } },
        hospital: { connect: { id: hospital.id } },
        firstName: 'Bill',
        lastName: 'Doctor',
        specialization: 'General Medicine',
        licenseNumber: 'TEST-BILL-LIC-1',
        isAvailable: true,
      },
    });
    await prisma.doctorSchedule.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        doctorId: doctor.id,
        dayOfWeek,
        startTime: '00:00',
        endTime: '23:59',
      })),
    });

    receptionistUser = await mkUser('recep', UserRole.RECEPTIONIST);
    await prisma.hospitalStaff.create({
      data: { userId: receptionistUser.id, hospitalId: hospital.id, firstName: 'Bill', lastName: 'Recep', department: 'Front Desk' },
    });
    nurseUser = await mkUser('nurse', UserRole.NURSE);
    await prisma.hospitalStaff.create({
      data: { userId: nurseUser.id, hospitalId: hospital.id, firstName: 'Bill', lastName: 'Nurse', department: 'Triage' },
    });
    otherReceptionistUser = await mkUser('recep2', UserRole.RECEPTIONIST);
    await prisma.hospitalStaff.create({
      data: { userId: otherReceptionistUser.id, hospitalId: otherHospital.id, firstName: 'Bill', lastName: 'Recep2', department: 'Front Desk' },
    });

    await mkPatient('insured', true);
    await mkPatient('cash', false);
    await mkPatient('stranger', false);

    adminToken = jwt.sign({ sub: adminUser.id, role: adminUser.role });
    doctorToken = jwt.sign({ sub: doctorUser.id, role: doctorUser.role });
    receptionistToken = jwt.sign({ sub: receptionistUser.id, role: receptionistUser.role });
    nurseToken = jwt.sign({ sub: nurseUser.id, role: nurseUser.role });
    otherReceptionistToken = jwt.sign({ sub: otherReceptionistUser.id, role: otherReceptionistUser.role });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  let insuredInvoiceId: string;
  let cashInvoiceId: string;
  let insuredTransactionRef: string;

  describe('insurance claims', () => {
    it('insured consult creates exactly one PENDING claim with the covered amount', async () => {
      const { invoice } = await runConsult('insured');
      insuredInvoiceId = invoice.id;
      expect(invoice.paymentStatus).toBe('INSURANCE_PENDING');
      expect(Number(invoice.totalAmount)).toBe(15000);

      const claims = await prisma.insuranceClaim.findMany({ where: { invoiceId: invoice.id } });
      expect(claims).toHaveLength(1);
      expect(claims[0].status).toBe('PENDING');
      expect(claims[0].provider).toBe('RSSB');
      expect(Number(claims[0].claimAmount)).toBe(12000); // 80% of 15,000
    });

    it('re-emitting invoice.created does not create a second claim (idempotent)', async () => {
      const emitter = app.get(EventEmitter2);
      await emitter.emitAsync('invoice.created', { invoiceId: insuredInvoiceId });
      await emitter.emitAsync('invoice.created', { invoiceId: insuredInvoiceId });
      expect(await prisma.insuranceClaim.count({ where: { invoiceId: insuredInvoiceId } })).toBe(1);
    });

    it('cash consult creates no claim', async () => {
      const { invoice } = await runConsult('cash');
      cashInvoiceId = invoice.id;
      expect(invoice.paymentStatus).toBe('UNPAID');
      expect(await prisma.insuranceClaim.count({ where: { invoiceId: invoice.id } })).toBe(0);
    });
  });

  describe('POST /payments/checkout-session', () => {
    const body = (amount: number) => ({ invoiceId: '', method: 'MTN_MOMO', amount });

    it('another patient gets 403', async () => {
      await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${patients.stranger.token}`)
        .send({ ...body(15000), invoiceId: cashInvoiceId })
        .expect(403);
    });

    it('staff of a different hospital gets 403', async () => {
      await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${otherReceptionistToken}`)
        .send({ ...body(15000), invoiceId: cashInvoiceId })
        .expect(403);
    });

    it('owner cannot pay a wrong amount', async () => {
      await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${patients.cash.token}`)
        .send({ ...body(1), invoiceId: cashInvoiceId })
        .expect(400);
    });

    it('owner opens a session and the mock webhook marks the invoice PAID', async () => {
      const session = await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${patients.cash.token}`)
        .send({ ...body(15000), invoiceId: cashInvoiceId })
        .expect(201);
      expect(session.body.status).toBe('PENDING');
      expect(session.body.amount).toBe(15000);

      // duplicate session is refused
      await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${patients.cash.token}`)
        .send({ ...body(15000), invoiceId: cashInvoiceId })
        .expect(409);

      await request(app.getHttpServer())
        .post('/payments/webhook/mock-callback')
        .set('X-Webhook-Secret', process.env.WEBHOOK_SECRET ?? '')
        .send({ transactionReference: session.body.transactionReference, status: 'SUCCESS' })
        .expect(200);

      const inv = await prisma.hospitalInvoice.findUnique({ where: { id: cashInvoiceId } });
      expect(inv?.paymentStatus).toBe('PAID');
    });

    it('insured patient is asked only for their 20% share; same-hospital receptionist may open it', async () => {
      await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${receptionistToken}`)
        .send({ ...body(15000), invoiceId: insuredInvoiceId })
        .expect(400);
      const session = await request(app.getHttpServer())
        .post('/payments/checkout-session')
        .set('Authorization', `Bearer ${receptionistToken}`)
        .send({ ...body(3000), invoiceId: insuredInvoiceId })
        .expect(201);
      expect(session.body.amount).toBe(3000);
      insuredTransactionRef = session.body.transactionReference;
    });
  });

  describe('GET /orders/quote', () => {
    it('returns the flat delivery fee', async () => {
      const res = await request(app.getHttpServer())
        .get('/orders/quote?type=DELIVERY')
        .set('Authorization', `Bearer ${patients.cash.token}`)
        .expect(200);
      expect(res.body.deliveryFee).toBe(2000);
      const pickup = await request(app.getHttpServer())
        .get('/orders/quote?type=PICKUP')
        .set('Authorization', `Bearer ${patients.cash.token}`)
        .expect(200);
      expect(pickup.body.deliveryFee).toBe(0);
      expect(pickup.body.flatDeliveryFee).toBe(2000);
    });
  });

  describe('claim reconcile (end to end on the generated claim)', () => {
    it('mock callback on an insured invoice settles only the patient share: stays INSURANCE_PENDING', async () => {
      await request(app.getHttpServer())
        .post('/payments/webhook/mock-callback')
        .set('X-Webhook-Secret', process.env.WEBHOOK_SECRET ?? '')
        .send({ transactionReference: insuredTransactionRef, status: 'SUCCESS' })
        .expect(200);
      const inv = await prisma.hospitalInvoice.findUnique({ where: { id: insuredInvoiceId } });
      expect(inv?.paymentStatus).toBe('INSURANCE_PENDING');
      const payment = await prisma.hospitalPayment.findUniqueOrThrow({ where: { id: insuredTransactionRef } });
      expect(payment.status).toBe('COMPLETED');
      expect(Number(payment.amount)).toBe(3000);
    });

    it('hospital admin reconciles the generated claim to PAID (patient share already paid); repeat is refused', async () => {
      const claim = await prisma.insuranceClaim.findUniqueOrThrow({ where: { invoiceId: insuredInvoiceId } });
      await request(app.getHttpServer())
        .patch(`/admin/claims/${claim.id}/reconcile`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ settledAmount: 12000 })
        .expect(200);
      const after = await prisma.insuranceClaim.findUniqueOrThrow({ where: { id: claim.id } });
      expect(after.status).toBe('PAID');
      expect(Number(after.settledAmount)).toBe(12000);
      const inv = await prisma.hospitalInvoice.findUnique({ where: { id: insuredInvoiceId } });
      expect(inv?.paymentStatus).toBe('PAID'); // insurer settled AND patient share paid
      await request(app.getHttpServer())
        .patch(`/admin/claims/${claim.id}/reconcile`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ settledAmount: 12000 })
        .expect(400);
    });
  });
});
