import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { VerificationController } from './verification.controller';
import { VerificationService } from './verification.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ThrottlerGuard } from '@nestjs/throttler';
import { setup } from './verification.testing';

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

describe('applicant verification routes (HTTP)', () => {
  let app: INestApplication;
  let h: ReturnType<typeof setup>;
  beforeAll(async () => {
    h = setup();
    const mod = await Test.createTestingModule({
      controllers: [VerificationController],
      providers: [{ provide: VerificationService, useValue: h.svc }],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(FakeJwtGuard)
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(async () => app?.close());
  const http = () => request(app.getHttpServer());

  it.each(['PATIENT', 'DOCTOR', 'PHARMACIST', 'SYSTEM_ADMIN', 'SUPER_ADMIN', 'NURSE', 'CASHIER'])(
    '%s is denied (403) on every route',
    async (role) => {
      const auth = `uA:${role}`;
      await http().get('/verification/me').set('Authorization', auth).expect(403);
      await http().get('/verification/PHARMACY/ph-A').set('Authorization', auth).expect(403);
      await http()
        .post('/verification/PHARMACY/ph-A/documents')
        .set('Authorization', auth)
        .field('docType', 'SECTOR_LICENCE')
        .attach('file', Buffer.from('%PDF-1.4 x'), 'a.pdf')
        .expect(403);
      await http().delete('/verification/PHARMACY/ph-A/documents/x').set('Authorization', auth).expect(403);
    },
  );
  it('no token is rejected', async () => {
    await http().get('/verification/me').expect(403);
  });
  it('GET /me for the owner returns the checklist with no-store', async () => {
    const res = await http().get('/verification/me').set('Authorization', 'uA:PHARMACY').expect(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toHaveLength(1);
    expect(res.body[0].subjectId).toBe('ph-A');
    expect(res.body[0].slots).toHaveLength(5);
  });
  it('applicant B gets 404 for A and the bad subjectType is 400', async () => {
    await http().get('/verification/PHARMACY/ph-A').set('Authorization', 'uB:PHARMACY').expect(404);
    await http().get('/verification/NOPE/ph-A').set('Authorization', 'uA:PHARMACY').expect(400);
  });
  it('multipart upload works end to end and a renamed executable is a 400', async () => {
    const ok = await http()
      .post('/verification/PHARMACY/ph-A/documents')
      .set('Authorization', 'uA:PHARMACY')
      .field('docType', 'RDB_FULL_REGISTRATION')
      .field('referenceNumber', 'RDB-123')
      .attach('file', Buffer.from('%PDF-1.4 hello'), { filename: 'licence.pdf', contentType: 'application/pdf' })
      .expect(201);
    expect(ok.body.status).toBe('PENDING_REVIEW');
    expect(ok.headers['cache-control']).toBe('private, no-store');
    const bad = await http()
      .post('/verification/PHARMACY/ph-A/documents')
      .set('Authorization', 'uA:PHARMACY')
      .field('docType', 'SECTOR_LICENCE')
      .attach('file', Buffer.from('MZ\x90\x00\x03\x00', 'latin1'), { filename: 'licence.pdf', contentType: 'application/pdf' })
      .expect(400);
    expect(bad.body.message).toMatch(/unsupported file type/);
  });
  it('an unknown form field is rejected (whitelist) and a file over the multer limit is 413', async () => {
    await http()
      .post('/verification/PHARMACY/ph-A/documents')
      .set('Authorization', 'uA:PHARMACY')
      .field('docType', 'SECTOR_LICENCE')
      .field('status', 'ACCEPTED')
      .attach('file', Buffer.from('%PDF-1.4 x'), 'a.pdf')
      .expect(400);
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(5 * 1024 * 1024 + 10)]);
    await http()
      .post('/verification/PHARMACY/ph-A/documents')
      .set('Authorization', 'uA:PHARMACY')
      .field('docType', 'SECTOR_LICENCE')
      .attach('file', big, 'big.pdf')
      .expect(413);
  });
});
