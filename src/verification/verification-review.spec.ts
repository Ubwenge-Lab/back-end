import 'reflect-metadata';
import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminService } from '../super-admin/super-admin.service';
import { VerificationReviewController } from '../super-admin/verification-review.controller';
import { VerificationReviewService } from './verification-review.service';
import { pdfFile, setup } from './verification.testing';
import { parseListPageParams } from '../common/utils/pagination';

const admin = { sub: 'sa1', role: 'SUPER_ADMIN', email: 'sa@example.com' };
const owner = { sub: 'uA', role: 'PHARMACY' };
const REQ = ['RDB_FULL_REGISTRATION', 'SECTOR_LICENCE', 'OWNER_ID_OR_PASSPORT'];

async function uploadAll(h: ReturnType<typeof setup>, docTypes = REQ) {
  for (const t of docTypes) await h.svc.upload(owner, 'PHARMACY', 'ph-A', pdfFile(), { docType: t } as any);
}

describe('review queue', () => {
  it('defaults to PENDING_REVIEW, oldest first, with subject names and no storage key', async () => {
    const h = setup();
    await uploadAll(h);
    await h.svc.upload({ sub: 'uB', role: 'PHARMACY' }, 'PHARMACY', 'ph-B', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    h.docs.rows[0].status = 'ACCEPTED';
    const page = await h.review.queue(h.review.parseFilters(), parseListPageParams());
    expect(page.total).toBe(3);
    expect(page.items.map((d) => d.status)).toEqual(['PENDING_REVIEW', 'PENDING_REVIEW', 'PENDING_REVIEW']);
    expect(page.items[0].subjectName).toBeTruthy();
    expect(JSON.stringify(page.items)).not.toMatch(/storageKey|verification\//);
    expect(page.nextCursor).toBeNull();
  });
  it('pages with limit/cursor and filters by subjectType and status', async () => {
    const h = setup();
    await uploadAll(h);
    await h.svc.upload({ sub: 'uM', role: 'BRANCH_MANAGER' }, 'BRANCH', 'b-1', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    const p1 = await h.review.queue(h.review.parseFilters('ALL'), parseListPageParams('3'));
    expect(p1.items).toHaveLength(3);
    expect(p1.total).toBe(4);
    expect(p1.nextCursor).toBe(p1.items[2].id);
    const p2 = await h.review.queue(h.review.parseFilters('ALL'), parseListPageParams('3', p1.nextCursor!));
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    const br = await h.review.queue(h.review.parseFilters(undefined, 'BRANCH'), parseListPageParams());
    expect(br.items.map((d) => d.subjectType)).toEqual(['BRANCH']);
  });
  it('rejects unknown filters', () => {
    const h = setup();
    expect(() => h.review.parseFilters('BOGUS')).toThrow('status must be');
    expect(() => h.review.parseFilters(undefined, 'PATIENT')).toThrow('subjectType must be');
  });
});

describe('open document', () => {
  it('returns a 5 minute signed URL and writes an audit entry without contents', async () => {
    const h = setup();
    await uploadAll(h, ['SECTOR_LICENCE']);
    const res = await h.review.open(admin, h.docs.rows[0].id, { ip: '1.2.3.4' });
    expect(res.url).toBeTruthy();
    expect(h.storage.signed).toEqual([{ key: h.docs.rows[0].storageKey, ttlSeconds: 300 }]);
    expect(res.expiresAt.getTime()).toBeGreaterThan(Date.now() + 290_000);
    const call = h.audit.log.mock.calls.find((c: any) => c[0].action === 'VERIFICATION_DOCUMENT_OPENED')![0];
    expect(call).toMatchObject({ actorId: 'sa1', actorRole: 'SUPER_ADMIN', targetId: h.docs.rows[0].id });
    expect(JSON.stringify(call)).not.toMatch(/memory:\/\/|%PDF|verification\/pharmacy/);
  });
  it('ttl follows DOCUMENT_URL_TTL_SECONDS', async () => {
    process.env.DOCUMENT_URL_TTL_SECONDS = '60';
    try {
      const h = setup();
      await uploadAll(h, ['SECTOR_LICENCE']);
      await h.review.open(admin, h.docs.rows[0].id);
      expect(h.storage.signed[0].ttlSeconds).toBe(60);
    } finally {
      delete process.env.DOCUMENT_URL_TTL_SECONDS;
    }
  });
  it('503 when storage is not configured, 404 for an unknown id', async () => {
    const h = setup({ configured: false });
    await expect(h.review.open(admin, 'x')).rejects.toMatchObject({ status: 503 });
    const h2 = setup();
    await expect(h2.review.open(admin, 'nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('accept / reject', () => {
  it('accepting every required document makes the subject VERIFIED and notifies generically', async () => {
    const h = setup();
    await uploadAll(h);
    for (const d of [...h.docs.rows]) await h.review.accept(admin, d.id, { expiresAt: '2030-01-01T00:00:00Z' });
    expect(h.pharmacies.rows[0].verificationStatus).toBe('VERIFIED');
    expect(h.pharmacies.rows[0].verificationReviewedByUserId).toBe('sa1');
    const actions = h.audit.log.mock.calls.map((c: any) => c[0].action);
    expect(actions.filter((a: string) => a === 'VERIFICATION_DOCUMENT_ACCEPTED')).toHaveLength(3);
    const msgs = h.notifications.create.mock.calls.map((c: any) => c[0]);
    expect(msgs.every((m: any) => m.userId === 'uA' && m.type === 'VERIFICATION_UPDATE')).toBe(true);
    expect(msgs.some((m: any) => m.title === 'Verification complete')).toBe(true);
    expect(JSON.stringify(msgs)).not.toMatch(/SECTOR_LICENCE|RDB|passport/i);
  });
  it('rejecting needs a reason, stores it, flags the subject REJECTED and keeps the reason out of the notification', async () => {
    const h = setup();
    await uploadAll(h, ['SECTOR_LICENCE']);
    await expect(h.review.reject(admin, h.docs.rows[0].id, '   ')).rejects.toMatchObject({ status: 400 });
    const out = await h.review.reject(admin, h.docs.rows[0].id, 'Photo is blurry');
    expect(out.status).toBe('REJECTED');
    expect(out.rejectionReason).toBe('Photo is blurry');
    expect(h.pharmacies.rows[0].verificationStatus).toBe('REJECTED');
    expect(JSON.stringify(h.notifications.create.mock.calls)).not.toContain('blurry');
    const call = h.audit.log.mock.calls.find((c: any) => c[0].action === 'VERIFICATION_DOCUMENT_REJECTED')![0];
    expect(call.metadata).not.toHaveProperty('reason');
    // the applicant can now replace it
    await expect(h.svc.upload(owner, 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any)).resolves.toBeDefined();
  });
  it('refuses an already-expired expiry date on accept', async () => {
    const h = setup();
    await uploadAll(h, ['SECTOR_LICENCE']);
    await expect(h.review.accept(admin, h.docs.rows[0].id, { expiresAt: '2020-01-01T00:00:00Z' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('ENFORCE_VERIFICATION_DOCS', () => {
  const build = () => {
    const h = setup();
    const prismaLike: any = h.prisma;
    prismaLike.pharmacy.rows[0].user = { email: 'o@example.com' };
    prismaLike.pharmacy.rows[0].status = 'PENDING';
    const email: any = { sendPharmacyApproval: jest.fn().mockResolvedValue(undefined) };
    const sa = new SuperAdminService(prismaLike, h.notifications, email, h.review);
    return { h, sa };
  };
  afterEach(() => delete process.env.ENFORCE_VERIFICATION_DOCS);

  it('off (default): approval works without documents', async () => {
    const { sa, h } = build();
    await sa.approvePharmacy('ph-A', {});
    expect(h.pharmacies.rows[0].status).toBe('APPROVED');
  });
  it('on: approval of an unverified pharmacy is 409 and changes nothing', async () => {
    process.env.ENFORCE_VERIFICATION_DOCS = 'true';
    const { sa, h } = build();
    await expect(sa.approvePharmacy('ph-A', {})).rejects.toMatchObject({ status: 409 });
    expect(h.pharmacies.rows[0].status).toBe('PENDING');
  });
  it('on: approval works once every required document is accepted', async () => {
    process.env.ENFORCE_VERIFICATION_DOCS = 'true';
    const { sa, h } = build();
    await uploadAll(h);
    for (const d of [...h.docs.rows]) await h.review.accept(admin, d.id, {});
    await sa.approvePharmacy('ph-A', {});
    expect(h.pharmacies.rows[0].status).toBe('APPROVED');
  });
  it('on: an expired document blocks approval even if the stored status says VERIFIED', async () => {
    process.env.ENFORCE_VERIFICATION_DOCS = 'true';
    const { sa, h } = build();
    await uploadAll(h);
    for (const d of [...h.docs.rows]) await h.review.accept(admin, d.id, { expiresAt: '2030-01-01T00:00:00Z' });
    h.docs.rows[0].expiresAt = new Date('2020-01-01T00:00:00Z');
    await expect(sa.approvePharmacy('ph-A', {})).rejects.toMatchObject({ status: 409 });
  });
  it('on: already-APPROVED subjects are grandfathered', async () => {
    process.env.ENFORCE_VERIFICATION_DOCS = 'true';
    const { sa, h } = build();
    h.pharmacies.rows[0].status = 'APPROVED';
    await expect(sa.approvePharmacy('ph-A', {})).resolves.toBeDefined();
  });
  it('on: branch approval is gated the same way', async () => {
    process.env.ENFORCE_VERIFICATION_DOCS = 'true';
    const { sa, h } = build();
    h.branches.rows[0].pharmacy = { verificationStatus: 'UNVERIFIED', status: 'APPROVED' };
    h.branches.rows[0].manager = { email: 'm@example.com' };
    await expect(sa.approveBranch('b-1')).rejects.toMatchObject({ status: 409 });
  });
  it('subject approve/reject for a hospital updates status, stamps the reviewer and audits', async () => {
    const { sa, h } = build();
    const out = await sa.approveVerificationSubject(admin, 'HOSPITAL', 'h-1', { note: 'ok' });
    expect(out.status).toBe('APPROVED');
    expect(h.hospitals.rows[0].status).toBe('APPROVED');
    const rej = await sa.rejectVerificationSubject(admin, 'HOSPITAL', 'h-1', 'Licence missing');
    expect(rej.status).toBe('REJECTED');
    expect(h.hospitals.rows[0]).toMatchObject({ status: 'REJECTED', verificationStatus: 'REJECTED', verificationReason: 'Licence missing' });
    const actions = h.audit.log.mock.calls.map((c: any) => c[0].action);
    expect(actions).toEqual(expect.arrayContaining(['VERIFICATION_SUBJECT_APPROVED', 'VERIFICATION_SUBJECT_REJECTED']));
  });
});

describe('expiry sweep', () => {
  it('marks accepted-and-past-expiry documents EXPIRED, recomputes subjects, and is idempotent', async () => {
    const h = setup();
    await uploadAll(h);
    for (const d of [...h.docs.rows]) await h.review.accept(admin, d.id, { expiresAt: '2027-06-01T00:00:00Z' });
    expect(h.pharmacies.rows[0].verificationStatus).toBe('VERIFIED');
    expect(await h.review.sweepExpired(new Date('2027-01-01'))).toEqual({ documents: 0, subjects: 0 });
    const first = await h.review.sweepExpired(new Date('2027-07-01'));
    expect(first).toEqual({ documents: 3, subjects: 1 });
    expect(h.docs.rows.every((d) => d.status === 'EXPIRED')).toBe(true);
    expect(h.pharmacies.rows[0].verificationStatus).toBe('EXPIRED');
    expect(await h.review.sweepExpired(new Date('2027-07-01'))).toEqual({ documents: 0, subjects: 0 });
  });
});

/** Test auth: token = "<userId>:<ROLE>". */
class FakeJwtGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [sub, role] = String(req.headers.authorization ?? '').split(':');
    if (!sub || !role) return false;
    req.user = { sub, role };
    return true;
  }
}

describe('review routes (HTTP): SUPER_ADMIN only', () => {
  let app: INestApplication;
  let h: ReturnType<typeof setup>;
  let docId: string;
  const approve = jest.fn().mockResolvedValue({ ok: true });
  beforeAll(async () => {
    h = setup();
    await uploadAll(h, ['SECTOR_LICENCE']);
    docId = h.docs.rows[0].id;
    const mod = await Test.createTestingModule({
      controllers: [VerificationReviewController],
      providers: [
        { provide: VerificationReviewService, useValue: h.review },
        { provide: SuperAdminService, useValue: { approveVerificationSubject: approve, rejectVerificationSubject: approve } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => app?.close());
  const http = () => request(app.getHttpServer());

  it.each(['SYSTEM_ADMIN', 'PATIENT', 'DOCTOR', 'PHARMACIST', 'PHARMACY', 'HOSPITAL_ADMIN', 'BRANCH_MANAGER'])(
    '%s is denied on every route',
    async (role) => {
      const a = `u1:${role}`;
      await http().get('/super-admin/verification/documents').set('Authorization', a).expect(403);
      await http().get('/super-admin/verification/subjects/PHARMACY/ph-A').set('Authorization', a).expect(403);
      await http().post(`/super-admin/verification/documents/${docId}/open`).set('Authorization', a).expect(403);
      await http().post(`/super-admin/verification/documents/${docId}/accept`).set('Authorization', a).send({}).expect(403);
      await http().post(`/super-admin/verification/documents/${docId}/reject`).set('Authorization', a).send({ reason: 'x' }).expect(403);
      await http().post('/super-admin/verification/subjects/PHARMACY/ph-A/approve').set('Authorization', a).send({}).expect(403);
      await http().post('/super-admin/verification/subjects/PHARMACY/ph-A/reject').set('Authorization', a).send({ reason: 'x' }).expect(403);
    },
  );
  it('SUPER_ADMIN gets the queue as a plain array with paging headers and no-store', async () => {
    const res = await http().get('/super-admin/verification/documents?limit=1').set('Authorization', 'sa1:SUPER_ADMIN').expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.headers['x-total-count']).toBe('1');
    expect(res.headers['cache-control']).toBe('private, no-store');
  });
  it('SUPER_ADMIN opens a document: signed URL, no-store, audited', async () => {
    const res = await http().post(`/super-admin/verification/documents/${docId}/open`).set('Authorization', 'sa1:SUPER_ADMIN').expect(200);
    expect(res.body.url).toBeTruthy();
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(h.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'VERIFICATION_DOCUMENT_OPENED' }));
  });
  it('bad filters are 400 and a reject without reason is 400', async () => {
    await http().get('/super-admin/verification/documents?status=NOPE').set('Authorization', 'sa1:SUPER_ADMIN').expect(400);
    await http().post(`/super-admin/verification/documents/${docId}/reject`).set('Authorization', 'sa1:SUPER_ADMIN').send({}).expect(400);
  });
});
