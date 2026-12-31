import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import request from 'supertest';
import { AuditService } from '../audit/audit.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { SignupDocumentsService } from '../verification/signup-documents.service';
import { setup } from '../verification/verification.testing';
import { documentCompleteness } from '../verification/verification-status.util';

const PDF_BYTES = Buffer.from('%PDF-1.7 signup test document, long enough to look like a file payload');
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const dataUrl = (b: Buffer, mime = 'application/pdf') => `data:${mime};base64,${b.toString('base64')}`;

class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [sub, role] = String(req.headers.authorization ?? '').split(':');
    if (!sub) return false;
    req.user = { sub, role };
    return true;
  }
}

const pharmacyBody = (extra: Record<string, unknown> = {}) => ({
  email: 'owner@pharm.rw',
  password: 'Passw0rd!x',
  confirmPassword: 'Passw0rd!x',
  pharmacyName: 'P',
  representativeName: 'R',
  phone: '0788000000',
  address: 'Kigali',
  latitude: -1.9,
  longitude: 30.1,
  dateOfIncorporation: '2020-01-01',
  ...extra,
});
const hospitalBody = (extra: Record<string, unknown> = {}) => ({
  email: 'admin@hosp.rw',
  password: 'Passw0rd!x',
  confirmPassword: 'Passw0rd!x',
  hospitalName: 'H',
  representativeName: 'R',
  phone: '0788000001',
  address: 'Kigali',
  ...extra,
});

async function build(configured: boolean) {
  const h = setup({ configured });
  // Sign-up creates the subject, so the shared fakes get matching rows on user.create.
  const created: any = { pharmacyCreate: undefined, hospitalCreate: undefined };
  const prisma: any = h.prisma;
  prisma.user = {
    create: jest.fn(async ({ data }: any) => {
      const id = `u-${data.role}`;
      const sub = data.pharmacy?.create ?? data.hospital?.create;
      const row = { id: `s-${data.role}`, userId: id, status: 'PENDING', verificationStatus: 'UNVERIFIED', verificationReason: null, ...sub };
      if (data.pharmacy) {
        created.pharmacyCreate = sub;
        prisma.pharmacy.rows.push(row);
        return { id, email: data.email, pharmacy: row };
      }
      created.hospitalCreate = sub;
      prisma.hospital.rows.push(row);
      return { id, email: data.email, hospital: row };
    }),
  };
  const usersService = { findByEmail: jest.fn().mockResolvedValue(null) };
  const signup = new SignupDocumentsService(h.svc, prisma);
  const notifications = { sendVerificationEmail: jest.fn().mockResolvedValue(undefined) };
  const authService = new AuthService(
    prisma,
    {} as any,
    { get: jest.fn() } as any,
    usersService as any,
    {} as any,
    {} as any,
    notifications as any,
    {} as any,
    {} as any,
    signup,
  );
  prisma.branchStatusForTest = 'INVITED';
  prisma.branch.findFirst = jest.fn(async ({ where }: any) =>
    where.managerId === 'uM'
      ? { id: 'b-1', managerId: 'uM', branchManagerEmail: 'm@x.rw', branchStatus: prisma.branchStatusForTest }
      : null,
  );
  const branchUpdate = jest.spyOn(prisma.branch, 'update');
  const mod = await Test.createTestingModule({
    controllers: [AuthController],
    providers: [
      { provide: AuthService, useValue: authService },
      { provide: AuditService, useValue: { log: jest.fn() } },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useClass(FakeJwtGuard)
    .overrideGuard(ThrottlerGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app: INestApplication = mod.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  return { app, h, created, prisma, branchUpdate };
}

describe.each([[true], [false]])('sign-up onto verification slots (storage configured: %s)', (configured) => {
  let ctx: Awaited<ReturnType<typeof build>>;
  beforeEach(async () => {
    ctx = await build(configured);
  });
  afterEach(async () => ctx.app.close());
  const http = () => request(ctx.app.getHttpServer());

  it('pharmacy: no documents at all creates the account and returns the next step', async () => {
    const res = await http().post('/auth/register/pharmacy').send(pharmacyBody()).expect(201);
    expect(res.body.status).toBe('PENDING');
    expect(res.body.pharmacyId).toBe('s-PHARMACY');
    expect(res.body.verification).toEqual({
      required: ['RDB_FULL_REGISTRATION', 'SECTOR_LICENCE', 'OWNER_ID_OR_PASSPORT'],
      optional: ['NCSA_DATA_PROTECTION_CERT', 'RDB_CERTIFICATE'],
      uploadPath: '/verification/PHARMACY/s-PHARMACY/documents',
      checklistPath: '/verification/me',
    });
    expect(ctx.created.pharmacyCreate.pharmacyLicense).toBeUndefined();
    expect(ctx.h.docs.rows).toHaveLength(0);
  });

  it('pharmacy: still rejects an incomplete body with 400 and creates nothing', async () => {
    await http().post('/auth/register/pharmacy').send({ email: 'x@y.rw' }).expect(400);
    expect(ctx.prisma.user.create).not.toHaveBeenCalled();
  });

  it('pharmacy: legacy base64 fields', async () => {
    const res = await http()
      .post('/auth/register/pharmacy')
      .send(pharmacyBody({ rdbCertificate: dataUrl(PDF_BYTES), pharmacyLicense: dataUrl(PNG_BYTES, 'image/png'), businessRegistration: 'RDB-12345' }))
      .expect(201);
    expect(res.body.verification.uploadPath).toContain('/verification/PHARMACY/');
    if (configured) {
      // files go to slots; the legacy columns stay empty; plain text stays in its column
      const types = ctx.h.docs.rows.map((d: any) => d.docType).sort();
      expect(types).toEqual(['RDB_CERTIFICATE', 'SECTOR_LICENCE']);
      expect(ctx.h.docs.rows.every((d: any) => d.status === 'PENDING_REVIEW' && d.uploadedByUserId === 'u-PHARMACY')).toBe(true);
      expect(ctx.h.storage.objects.size).toBe(2);
      expect(ctx.created.pharmacyCreate.rdbCertificate).toBeUndefined();
      expect(ctx.created.pharmacyCreate.pharmacyLicense).toBeUndefined();
      expect(ctx.created.pharmacyCreate.businessRegistration).toBe('RDB-12345');
      expect(ctx.h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'VERIFICATION_DOCUMENT_UPLOADED' }));
      expect(JSON.stringify(ctx.h.audit.log.mock.calls)).not.toContain('base64');
    } else {
      expect(ctx.h.docs.rows).toHaveLength(0);
      expect(ctx.created.pharmacyCreate.rdbCertificate).toBe(dataUrl(PDF_BYTES));
      expect(ctx.created.pharmacyCreate.pharmacyLicense).toBe(dataUrl(PNG_BYTES, 'image/png'));
      expect(ctx.created.pharmacyCreate.businessRegistration).toBe('RDB-12345');
    }
  });

  it('hospital: no documents, then legacy base64 (businessRegistration -> RDB_FULL_REGISTRATION, hospitalLicense -> SECTOR_LICENCE)', async () => {
    const none = await http().post('/auth/register/hospital').send(hospitalBody()).expect(201);
    expect(none.body.verification.required).toContain('SECTOR_LICENCE');
    expect(none.body.verification.uploadPath).toBe('/verification/HOSPITAL/s-HOSPITAL_ADMIN/documents');
    await http()
      .post('/auth/register/hospital')
      .send(hospitalBody({ businessRegistration: dataUrl(PDF_BYTES), hospitalLicense: dataUrl(PDF_BYTES) }))
      .expect(201);
    if (configured) {
      expect(ctx.h.docs.rows.map((d: any) => d.docType).sort()).toEqual(['RDB_FULL_REGISTRATION', 'SECTOR_LICENCE']);
    } else {
      expect(ctx.h.docs.rows).toHaveLength(0);
      expect(ctx.created.hospitalCreate.pharmacyLicense).toBe(dataUrl(PDF_BYTES));
    }
  });

  it('branch licence: optional; an empty body moves an INVITED branch to PENDING and returns the next step', async () => {
    const res = await http().put('/auth/branch/upload-license').set('Authorization', 'uM:BRANCH_MANAGER').send({}).expect(200);
    expect(res.body.verification.required).toEqual(['SECTOR_LICENCE']);
    expect(res.body.verification.uploadPath).toBe('/verification/BRANCH/b-1/documents');
    expect(ctx.branchUpdate).toHaveBeenCalledTimes(1);
    expect((ctx.branchUpdate.mock.calls[0][0] as any).data).toEqual({ branchStatus: 'PENDING' });
    expect(ctx.h.docs.rows).toHaveLength(0);
  });

  it.each(['PENDING', 'APPROVED', 'REJECTED'])('branch licence: an empty body leaves a %s branch untouched', async (status) => {
    ctx.prisma.branchStatusForTest = status;
    await http().put('/auth/branch/upload-license').set('Authorization', 'uM:BRANCH_MANAGER').send({}).expect(200);
    expect(ctx.branchUpdate).not.toHaveBeenCalled();
  });

  it('branch licence: legacy base64', async () => {
    await http()
      .put('/auth/branch/upload-license')
      .set('Authorization', 'uM:BRANCH_MANAGER')
      .send({ pharmacyLicense: dataUrl(PDF_BYTES) })
      .expect(200);
    expect(ctx.branchUpdate).toHaveBeenCalled();
    if (configured) {
      expect(ctx.h.docs.rows.map((d: any) => d.docType)).toEqual(['SECTOR_LICENCE']);
      expect(ctx.h.docs.rows[0].subjectType).toBe('BRANCH');
    } else {
      expect(ctx.h.docs.rows).toHaveLength(0);
      expect((ctx.branchUpdate.mock.calls[0][0] as any).data.pharmacyLicense).toBe(dataUrl(PDF_BYTES));
    }
  });
});

describe('legacy document validation (storage configured)', () => {
  let ctx: Awaited<ReturnType<typeof build>>;
  beforeEach(async () => {
    ctx = await build(true);
  });
  afterEach(async () => ctx.app.close());
  const http = () => request(ctx.app.getHttpServer());

  it('a data URL that is not a supported file type is a clean 400 with no account created', async () => {
    await http()
      .post('/auth/register/pharmacy')
      .send(pharmacyBody({ pharmacyLicense: dataUrl(Buffer.from('<html>not a pdf at all, just text</html>'), 'application/pdf') }))
      .expect(400);
    expect(ctx.prisma.user.create).not.toHaveBeenCalled();
  });

  it('a file over the size limit is 413 (service level; the HTTP body limit is separate)', () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(5 * 1024 * 1024 + 10, 65)]);
    const signup = new SignupDocumentsService(ctx.h.svc, ctx.prisma);
    expect(() => signup.prepare([{ field: 'rdbCertificate', value: dataUrl(big) }])).toThrow(/larger than/);
    expect(() => signup.prepare([{ field: 'rdbCertificate', value: big.toString('base64') }])).toThrow(/larger than/);
  });

  it('the type comes from the bytes, not the claimed mime', async () => {
    await http().post('/auth/register/pharmacy').send(pharmacyBody({ rdbCertificate: dataUrl(PNG_BYTES, 'application/pdf') })).expect(201);
    expect(ctx.h.docs.rows[0].contentType).toBe('image/png');
  });

  it('raw base64 of a supported file is stored; plain text stays in the column', async () => {
    await http()
      .post('/auth/register/pharmacy')
      .send(pharmacyBody({ rdbCertificate: PDF_BYTES.toString('base64'), pharmacyLicense: 'LIC-2020-001' }))
      .expect(201);
    expect(ctx.h.docs.rows.map((d: any) => d.docType)).toEqual(['RDB_CERTIFICATE']);
    expect(ctx.created.pharmacyCreate.pharmacyLicense).toBe('LIC-2020-001');
  });

  it('a failing store falls back to the legacy column and the sign-up still succeeds', async () => {
    jest.spyOn(ctx.h.storage, 'put').mockRejectedValue(new Error('r2 down'));
    const update = jest.spyOn(ctx.prisma.pharmacy, 'update');
    await http().post('/auth/register/pharmacy').send(pharmacyBody({ pharmacyLicense: dataUrl(PDF_BYTES) })).expect(201);
    expect(ctx.h.docs.rows).toHaveLength(0);
    expect(update).toHaveBeenCalledWith({ where: { id: 's-PHARMACY' }, data: { pharmacyLicense: dataUrl(PDF_BYTES) } });
  });
});

describe('documentCompleteness (super-admin queue)', () => {
  const doc = (docType: string, status: string, extra: any = {}) => ({ docType, status, expiresAt: null, createdAt: new Date(), ...extra }) as any;
  it('counts accepted vs missing required slots', () => {
    const c = documentCompleteness('PHARMACY', [
      doc('RDB_FULL_REGISTRATION', 'ACCEPTED'),
      doc('SECTOR_LICENCE', 'PENDING_REVIEW'),
      doc('NCSA_DATA_PROTECTION_CERT', 'ACCEPTED'),
    ]);
    expect(c).toEqual({
      requiredTotal: 3,
      requiredAccepted: 1,
      missing: ['OWNER_ID_OR_PASSPORT'],
      pendingReview: ['SECTOR_LICENCE'],
      rejectedOrExpired: [],
      complete: false,
    });
  });
  it('is complete only when every required slot is accepted and unexpired', () => {
    const all = ['RDB_FULL_REGISTRATION', 'SECTOR_LICENCE', 'OWNER_ID_OR_PASSPORT'].map((t) => doc(t, 'ACCEPTED'));
    expect(documentCompleteness('PHARMACY', all).complete).toBe(true);
    all[1].expiresAt = new Date(Date.now() - 1000);
    const c = documentCompleteness('PHARMACY', all);
    expect(c.complete).toBe(false);
    expect(c.rejectedOrExpired).toEqual(['SECTOR_LICENCE']);
  });
  it('branch only needs its own licence', () => {
    expect(documentCompleteness('BRANCH', []).missing).toEqual(['SECTOR_LICENCE']);
  });
});

describe('super-admin queue completeness', () => {
  it('completenessFor returns one entry per subject from a single query', async () => {
    const h = setup();
    await h.svc.upload({ sub: 'uA', role: 'PHARMACY' }, 'PHARMACY', 'ph-A', { buffer: PDF_BYTES, size: PDF_BYTES.length }, { docType: 'SECTOR_LICENCE' } as any);
    const find = jest.spyOn(h.prisma.verificationDocument, 'findMany');
    const map = await h.review.completenessFor('PHARMACY', ['ph-A', 'ph-B']);
    expect(find).toHaveBeenCalledTimes(1);
    expect(map.get('ph-A')!.pendingReview).toEqual(['SECTOR_LICENCE']);
    expect(map.get('ph-A')!.missing).toEqual(['RDB_FULL_REGISTRATION', 'OWNER_ID_OR_PASSPORT']);
    expect(map.get('ph-B')!.requiredAccepted).toBe(0);
    expect((await h.review.completenessFor('PHARMACY', [])).size).toBe(0);
  });
});
