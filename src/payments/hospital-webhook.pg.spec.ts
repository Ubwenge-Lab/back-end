import { PrismaClient } from '@prisma/client';
import { PaymentsService } from './payments.service';

/**
 * Real-Postgres check of the hospital payment webhook (amount, currency,
 * replay, provider reference reuse). Runs only when PG_INTEGRATION_URL points
 * at a scratch database with migrations applied; otherwise it is skipped.
 */
const url = process.env.PG_INTEGRATION_URL;
const d = url ? describe : describe.skip;

d('hospital payment webhook against real Postgres', () => {
  let prisma: PrismaClient;
  let service: PaymentsService;
  const tag = `wh${Date.now()}`;
  let hospitalId: string;
  let patientId: string;
  const invoices: string[] = [];

  const invoice = async (total: number) => {
    const i = await prisma.hospitalInvoice.create({
      data: { hospitalId, patientId, totalAmount: total },
    });
    invoices.push(i.id);
    return i.id;
  };
  const body = (invoiceId: string, over: Record<string, unknown> = {}) =>
    ({
      invoiceId,
      status: 'SUCCESSFUL',
      transactionRef: `${tag}-${Math.random()}`,
      amount: 2500,
      currency: 'RWF',
      ...over,
    }) as any;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    service = new PaymentsService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const hu = await prisma.user.create({
      data: {
        email: `${tag}-h@example.test`,
        password: 'x',
        role: 'HOSPITAL_ADMIN' as any,
      },
    });
    const pu = await prisma.user.create({
      data: {
        email: `${tag}-p@example.test`,
        password: 'x',
        role: 'PATIENT' as any,
      },
    });
    hospitalId = (
      await prisma.hospital.create({
        data: { userId: hu.id, name: tag, address: 'x', phone: '0' } as any,
      })
    ).id;
    patientId = (
      await prisma.patient.create({
        data: {
          userId: pu.id,
          firstName: 'A',
          lastName: 'B',
          phone: tag,
        } as any,
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.webhookEvent.deleteMany({
      where: { eventRef: { startsWith: tag } },
    });
    await prisma.hospitalInvoice.deleteMany({
      where: { id: { in: invoices } },
    });
    await prisma.patient.deleteMany({ where: { id: patientId } });
    await prisma.hospital.deleteMany({ where: { id: hospitalId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it('wrong amount and wrong currency leave the invoice unpaid', async () => {
    const id = await invoice(2500);
    expect(
      (await service.processHospitalPaymentWebhook(body(id, { amount: 1 })))
        .message,
    ).toBe('Amount mismatch');
    expect(
      (
        await service.processHospitalPaymentWebhook(
          body(id, { currency: 'USD' }),
        )
      ).message,
    ).toBe('Invalid currency');
    expect(
      (await prisma.hospitalInvoice.findUnique({ where: { id } }))
        ?.paymentStatus,
    ).toBe('UNPAID');
  });

  it('exact amount settles once; the same delivery again is a harmless replay', async () => {
    const id = await invoice(2500);
    const b = body(id);
    expect((await service.processHospitalPaymentWebhook(b)).status).toBe(
      'success',
    );
    expect(
      (await prisma.hospitalInvoice.findUnique({ where: { id } }))
        ?.paymentStatus,
    ).toBe('PAID');
    const again = await service.processHospitalPaymentWebhook(b);
    expect(again.status).toBe('success');
    expect(
      await prisma.webhookEvent.count({
        where: { eventRef: b.transactionRef },
      }),
    ).toBe(1);
  });

  it('one provider reference cannot settle a second invoice', async () => {
    const a = await invoice(2500);
    const b = await invoice(2500);
    const ref = `${tag}-shared`;
    await service.processHospitalPaymentWebhook(
      body(a, { transactionRef: ref }),
    );
    const res = await service.processHospitalPaymentWebhook(
      body(b, { transactionRef: ref }),
    );
    expect(res).toEqual({
      status: 'failed',
      message: 'Transaction already used',
    });
    expect(
      (await prisma.hospitalInvoice.findUnique({ where: { id: b } }))
        ?.paymentStatus,
    ).toBe('UNPAID');
  });

  it('two concurrent deliveries of one event settle exactly once', async () => {
    const id = await invoice(2500);
    const b = body(id);
    const out = await Promise.allSettled([
      service.processHospitalPaymentWebhook(b),
      service.processHospitalPaymentWebhook(b),
    ]);
    expect(
      await prisma.webhookEvent.count({
        where: { eventRef: b.transactionRef },
      }),
    ).toBe(1);
    expect(
      (await prisma.hospitalInvoice.findUnique({ where: { id } }))
        ?.paymentStatus,
    ).toBe('PAID');
    expect(
      out.filter((o) => o.status === 'fulfilled').length,
    ).toBeGreaterThanOrEqual(1);
  });
});
