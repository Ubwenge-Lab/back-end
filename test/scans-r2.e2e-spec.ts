// Opt-in: runs only when R2_TEST_ENDPOINT is set (an S3-compatible endpoint with an
// existing bucket, e.g. MinIO / S3Mock locally). Needs R2_BUCKET and the key pair too.
// Skipped in CI smoke because it needs an object store.
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

const enabled = !!process.env.R2_TEST_ENDPOINT;
const d = enabled ? describe : describe.skip;

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('scan-e2e-bytes-' + Date.now()),
]);

d('Prescription scans on object storage (e2e)', () => {
  jest.setTimeout(60000);
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  const tok: Record<string, string> = {};
  let rxId: string;
  let scanId: string;

  async function cleanup() {
    await prisma.prescriptionScan.deleteMany({ where: { patient: { user: { email: { startsWith: 'test_scan_' } } } } });
    await prisma.prescription.deleteMany({ where: { patient: { user: { email: { startsWith: 'test_scan_' } } } } });
    await prisma.patient.deleteMany({ where: { user: { email: { startsWith: 'test_scan_' } } } });
    await prisma.hospital.deleteMany({ where: { name: { startsWith: 'TEST_SCAN_' } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'test_scan_' } } });
  }
  const mk = (k: string, role: UserRole) =>
    prisma.user.create({ data: { email: `test_scan_${k}@x.com`, password: 'x', role, isVerified: true } });

  beforeAll(async () => {
    process.env.R2_ENDPOINT = process.env.R2_TEST_ENDPOINT;
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();
    const ua = await mk('a', UserRole.PATIENT);
    const ub = await mk('b', UserRole.PATIENT);
    const pa = await prisma.patient.create({ data: { userId: ua.id, firstName: 'A', lastName: 'A', phone: '+250788111001' } });
    await prisma.patient.create({ data: { userId: ub.id, firstName: 'B', lastName: 'B', phone: '+250788111002' } });
    const h1u = await mk('h1', UserRole.HOSPITAL_ADMIN);
    const h2u = await mk('h2', UserRole.HOSPITAL_ADMIN);
    const h1 = await prisma.hospital.create({ data: { userId: h1u.id, name: 'TEST_SCAN_H1', address: 'x', phone: '+250788111003' } });
    await prisma.hospital.create({ data: { userId: h2u.id, name: 'TEST_SCAN_H2', address: 'x', phone: '+250788111004' } });
    const rx = await prisma.prescription.create({ data: { patientId: pa.id, hospitalId: h1.id } });
    rxId = rx.id;
    for (const u of [ua, ub, h1u, h2u]) tok[u.email.slice(10, -6)] = jwt.sign({ sub: u.id, role: u.role });
  });

  afterAll(async () => {
    if (prisma) await cleanup();
    if (app) await app.close();
  });

  const auth = (k: string) => ({ Authorization: `Bearer ${tok[k]}` });

  it('rejects a non-image (magic bytes) even with an image header', async () => {
    await request(app.getHttpServer()).post('/scans').set(auth('a'))
      .attach('file', Buffer.from('<html>not an image at all</html>'), { filename: 'x.png', contentType: 'image/png' })
      .expect(400);
  });

  it('owner uploads, links, lists; signed URL returns identical bytes', async () => {
    const up = await request(app.getHttpServer()).post('/scans').set(auth('a'))
      .attach('file', PNG, { filename: '../../evil name.png', contentType: 'image/png' })
      .field('prescriptionId', rxId).expect(201);
    scanId = up.body.id;
    expect(up.body.objectKey).toBeUndefined();
    const stored = await prisma.prescriptionScan.findUnique({ where: { id: scanId } });
    expect(stored!.objectKey).toMatch(/^scans\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/);
    const mine = await request(app.getHttpServer()).get('/scans/mine').set(auth('a')).expect(200);
    expect(mine.body.map((s: any) => s.id)).toContain(scanId);
    const u = await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('a')).expect(200);
    expect(u.body.expiresInSeconds).toBe(300);
    const res = await fetch(u.body.url);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('other patient and other-hospital staff get 403; same-hospital staff allowed', async () => {
    await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('b')).expect(403);
    await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('h2')).expect(403);
    await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('h1')).expect(200);
    await request(app.getHttpServer()).get(`/scans/prescription/${rxId}`).set(auth('h2')).expect(403);
  });

  it('only the owner can delete; object is gone afterwards', async () => {
    await request(app.getHttpServer()).delete(`/scans/${scanId}`).set(auth('b')).expect(403);
    const u = await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('a')).expect(200);
    await request(app.getHttpServer()).delete(`/scans/${scanId}`).set(auth('a')).expect(200);
    await request(app.getHttpServer()).get(`/scans/${scanId}/url`).set(auth('a')).expect(404);
    expect((await fetch(u.body.url)).status).toBe(404);
    expect((await prisma.prescriptionScan.findUnique({ where: { id: scanId } }))!.deletedAt).not.toBeNull();
  });
});
