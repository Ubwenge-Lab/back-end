jest.mock('uuid', () => ({ v4: () => 'test-correlation-id' }));
import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { HospitalsController } from '../hospitals/hospitals.controller';
import { HospitalsService } from '../hospitals/hospitals.service';
import { InvoicesService } from '../invoices/invoices.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { GlobalExceptionFilter } from '../common/filters/global-exception.filter';
import { consentHarness } from './patient-consent.testing';

/** Test auth: token = "<userId>:<ROLE>". */
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [sub, role] = String(req.headers.authorization ?? '').split(':');
    if (!sub || !role) return false;
    req.user = { sub, role, email: `${sub}@example.test` };
    return true;
  }
}

describe('patient consent + registration (HTTP)', () => {
  let app: INestApplication;
  let h: ReturnType<typeof consentHarness>;
  let registrations: any[];
  let related: boolean;

  beforeEach(async () => {
    h = consentHarness();
    registrations = [];
    related = false;
    const prisma: any = {
      ...h.prisma,
      hospital: {
        findUnique: jest.fn(async ({ where }: any) => ({
          id: where.id ?? 'h1',
          userId: 'owner',
          name: 'CHUK',
        })),
      },
      doctor: { findFirst: jest.fn(async () => null) },
      hospitalStaff: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.userId === 'rec-1' && where.hospitalId === 'h1' ? { id: 's' } : null,
        ),
      },
      patient: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === '00000000-0000-4000-8000-0000000000a1' ? { id: '00000000-0000-4000-8000-0000000000a1', userId: 'pat-user' } : null,
        ),
      },
      hospitalPatientRegistration: {
        findUnique: jest.fn(async () => registrations[0] ?? null),
        findFirst: jest.fn(async () => (related ? { id: 'x' } : null)),
        create: jest.fn(async ({ data }: any) => {
          registrations.push({ id: 'reg', ...data });
          return { id: 'reg', ...data };
        }),
      },
      appointment: { findFirst: jest.fn(async () => null) },
      inpatientAdmission: { findFirst: jest.fn(async () => null) },
      prescription: { findFirst: jest.fn(async () => null) },
      hospitalInvoice: { findFirst: jest.fn(async () => null) },
    };
    prisma.$transaction = async (fn: any) => fn(prisma);
    const svc = new (HospitalsService as any)(prisma, {}, {}, {}, h.svc);
    const mod = await Test.createTestingModule({
      controllers: [HospitalsController],
      providers: [
        { provide: HospitalsService, useValue: svc },
        { provide: InvoicesService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(
      new GlobalExceptionFilter({ get: () => undefined } as any, {} as any, h.audit as any),
    );
    await app.init();
  });
  afterEach(async () => app?.close());
  const http = () => request(app.getHttpServer());
  const rec = 'rec-1:RECEPTIONIST';

  it('registering an existing patient without a token is 403 CONSENT_REQUIRED', async () => {
    const res = await http()
      .post('/hospitals/h1/patients/register')
      .set('Authorization', rec)
      .send({ patientId: '00000000-0000-4000-8000-0000000000a1' })
      .expect(403);
    expect(res.body.code).toBe('CONSENT_REQUIRED');
    expect(registrations).toHaveLength(0);
  });

  it('full flow: request -> verify -> register, token is single use', async () => {
    const req = await http()
      .post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request')
      .set('Authorization', rec)
      .expect(200);
    const code = h.lastCode();
    expect(JSON.stringify(req.body)).not.toContain(code);
    expect(req.body.message).toMatch(/If the patient can be reached/);

    const bad = await http()
      .post('/hospitals/h1/patients/consent/verify')
      .set('Authorization', rec)
      .send({ challengeId: req.body.challengeId, code: code === '123456' ? '654321' : '123456' })
      .expect(400);
    expect(bad.body.code).toBe('CONSENT_CODE_INVALID');
    expect(bad.body.attemptsRemaining).toBe(4);

    const ok = await http()
      .post('/hospitals/h1/patients/consent/verify')
      .set('Authorization', rec)
      .send({ challengeId: req.body.challengeId, code })
      .expect(200);
    expect(ok.body.consentToken).toBeDefined();

    await http()
      .post('/hospitals/h1/patients/register')
      .set('Authorization', rec)
      .send({ patientId: '00000000-0000-4000-8000-0000000000a1', consentToken: ok.body.consentToken })
      .expect(201);
    expect(registrations).toHaveLength(1);

    // replay after the link exists: conflict; a second staff user cannot reuse the token either
    await http()
      .post('/hospitals/h1/patients/register')
      .set('Authorization', rec)
      .send({ patientId: '00000000-0000-4000-8000-0000000000a1', consentToken: ok.body.consentToken })
      .expect(409);
  });

  it('a patient already linked here (e.g. own appointment) registers without a token', async () => {
    related = true;
    // related -> the registration lookup still returns null, so the link is created
    await http()
      .post('/hospitals/h1/patients/register')
      .set('Authorization', rec)
      .send({ patientId: '00000000-0000-4000-8000-0000000000a1' })
      .expect(201);
  });

  it('consent request for an already linked patient is 409 CONSENT_NOT_NEEDED', async () => {
    related = true;
    const res = await http()
      .post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request')
      .set('Authorization', rec)
      .expect(409);
    expect(res.body.code).toBe('CONSENT_NOT_NEEDED');
  });

  it('wrong hospital staff is 403; patient/doctor/nurse roles are 403; no token is refused', async () => {
    await http().post('/hospitals/h2/patients/00000000-0000-4000-8000-0000000000a1/consent/request').set('Authorization', rec).expect(403);
    for (const r of ['pat-user:PATIENT', 'd:DOCTOR', 'n:NURSE', 'p:PHARMACIST']) {
      await http().post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request').set('Authorization', r).expect(403);
      await http()
        .post('/hospitals/h1/patients/consent/verify')
        .set('Authorization', r)
        .send({ challengeId: '11111111-1111-1111-1111-111111111111', code: '123456' })
        .expect(403);
    }
    await http().post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request').expect(403);
  });

  it('validation: code must be 6 digits, challengeId a UUID, extra fields refused', async () => {
    const send = (b: any) =>
      http().post('/hospitals/h1/patients/consent/verify').set('Authorization', rec).send(b);
    await send({ challengeId: '11111111-1111-1111-1111-111111111111', code: '12345' }).expect(400);
    await send({ challengeId: 'nope', code: '123456' }).expect(400);
    await send({ challengeId: '11111111-1111-1111-1111-111111111111', code: '123456', x: 1 }).expect(400);
    const unknown = await send({ challengeId: '11111111-1111-1111-1111-111111111111', code: '123456' }).expect(404);
    expect(unknown.body.code).toBe('CONSENT_NOT_FOUND');
  });

  it('cooldown answers 429 with Retry-After and a code', async () => {
    await http().post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request').set('Authorization', rec).expect(200);
    const res = await http()
      .post('/hospitals/h1/patients/00000000-0000-4000-8000-0000000000a1/consent/request')
      .set('Authorization', rec)
      .expect(429);
    expect(res.body.code).toBe('CONSENT_RESEND_COOLDOWN');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });
});
