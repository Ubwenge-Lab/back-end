import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PrismaService } from '../prisma/prisma.service';
import { InMemoryDocumentStorage } from '../verification/storage/in-memory-document-storage';
import { setLegacyDocumentStorage } from '../common/legacy-documents/legacy-document-store';
import {
  isDocRef,
  makeDocRef,
  materializeDocumentValue,
  verifyDocRef,
} from '../common/legacy-documents/document-ref';
import { resolveDocumentRefs } from '../common/legacy-documents/legacy-document-hooks';
import { correlationStorage } from '../logger/correlation.storage';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body')]);
const PDF = Buffer.from('%PDF-1.4 test');
let currentUser = 'user-a';
const attachedKeys = new Set<string>();

describe('uploads go to document storage when configured', () => {
  let app: INestApplication;
  let storage: InMemoryDocumentStorage;
  const prevSecret = process.env.JWT_SECRET;

  beforeAll(async () => {
    process.env.JWT_SECRET = randomBytes(24).toString('hex');
    const prisma = { $queryRawUnsafe: async (_sql: string, key: string) => (attachedKeys.has(key) ? [1] : []) };
    const mod = await Test.createTestingModule({
      controllers: [UploadController],
      providers: [UploadService, { provide: PrismaService, useValue: prisma }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = { sub: currentUser };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => {
    setLegacyDocumentStorage(null);
    process.env.JWT_SECRET = prevSecret;
    await app?.close();
  });
  beforeEach(() => {
    storage = new InMemoryDocumentStorage();
    setLegacyDocumentStorage(storage);
    currentUser = 'user-a';
    attachedKeys.clear();
    delete process.env.UPLOAD_STORAGE_DISABLED;
  });
  const http = () => request(app.getHttpServer());
  const up = (path: string, buf = PDF, type = 'application/pdf') =>
    http().post(path).attach('file', buf, { filename: 'x.bin', contentType: type });

  it('stores the object under a provider-neutral key and returns a reference, not the bytes', async () => {
    const res = await up('/upload/prescription').expect(201);
    expect(res.body.storage).toBe('object');
    expect(res.body.storageKey).toMatch(/^prescription\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.pdf$/);
    expect(res.body.url).toBe(res.body.ref);
    expect(isDocRef(res.body.url)).toBe(true);
    expect(res.body.url).not.toContain('base64');
    expect(res.body.contentType).toBe('application/pdf');
    expect(res.body.size).toBe(PDF.length);
    expect(res.body.fileType).toBe('application/pdf');
    expect(res.body.previewUrl).toBeDefined();
    expect(storage.signed[0].ttlSeconds).toBeLessThanOrEqual(300);
    expect(storage.objects.get(res.body.storageKey)?.body.equals(PDF)).toBe(true);
  });

  it.each([
    ['/upload/license', 'license/'],
    ['/upload/diagnostic-result', 'diagnostic-result/'],
  ])('%s uses its own key prefix', async (path, prefix) => {
    const res = await up(path, PNG, 'image/png').expect(201);
    expect(res.body.storageKey.startsWith(prefix)).toBe(true);
    expect(res.body.storageKey.endsWith('.png')).toBe(true);
  });

  it('magic-number validation still applies (nothing is stored for a fake PDF)', async () => {
    await up('/upload/prescription', Buffer.from('MZ not a pdf'), 'application/pdf').expect(400);
    expect(storage.objects.size).toBe(0);
  });

  it('falls back to the data URI when storage is not configured', async () => {
    setLegacyDocumentStorage(new InMemoryDocumentStorage(false));
    const res = await up('/upload/prescription').expect(201);
    expect(res.body.url).toMatch(/^data:application\/pdf;base64,/);
    expect(res.body.storageKey).toBeUndefined();
  });

  it('legacy=1 and UPLOAD_STORAGE_DISABLED=1 both give the old data URI', async () => {
    const a = await http()
      .post('/upload/prescription?legacy=1')
      .attach('file', PDF, { filename: 'x.pdf', contentType: 'application/pdf' })
      .expect(201);
    expect(a.body.url).toMatch(/^data:/);
    process.env.UPLOAD_STORAGE_DISABLED = '1';
    const b = await up('/upload/prescription').expect(201);
    expect(b.body.url).toMatch(/^data:/);
    expect(storage.objects.size).toBe(0);
  });

  it('medication images stay inline (not a migrated column)', async () => {
    const res = await up('/upload/medication-image', PNG, 'image/png').expect(201);
    expect(res.body.url).toMatch(/^data:image\/png;base64,/);
    expect(storage.objects.size).toBe(0);
  });

  it('storage write failure is a 503, never a silent database fallback', async () => {
    storage.put = async () => {
      throw new Error('down');
    };
    await up('/upload/prescription').expect(503);
  });

  it('GET /upload/preview: owner gets a fresh signed URL, another user and a forged ref get 400', async () => {
    const { body } = await up('/upload/prescription').expect(201);
    const ok = await http().get('/upload/preview').query({ ref: body.ref }).expect(200);
    expect(ok.body.previewUrl).toBeDefined();
    currentUser = 'user-b';
    await http().get('/upload/preview').query({ ref: body.ref }).expect(400);
    currentUser = 'user-a';
    await http().get('/upload/preview').query({ ref: body.ref.slice(0, -1) + 'x' }).expect(400);
    await http().get('/upload/preview').query({ ref: 'data:application/pdf;base64,AAAA' }).expect(400);
  });

  it('DELETE /upload/file: removes an unattached own object; refuses another user, attached, and legacy values', async () => {
    const { body } = await up('/upload/prescription').expect(201);
    currentUser = 'user-b';
    await http().delete('/upload/file').send({ fileUrl: body.ref }).expect(400);
    expect(storage.objects.has(body.storageKey)).toBe(true);
    currentUser = 'user-a';
    attachedKeys.add(body.storageKey);
    await http().delete('/upload/file').send({ fileUrl: body.ref }).expect(400);
    attachedKeys.clear();
    const del = await http().delete('/upload/file').send({ fileUrl: body.ref }).expect(200);
    expect(del.body.deleted).toBe(true);
    expect(storage.objects.has(body.storageKey)).toBe(false);
    const legacy = await http().delete('/upload/file').send({ fileUrl: 'data:x' }).expect(200);
    expect(legacy.body.deleted).toBe(false);
  });
});

describe('references on write paths', () => {
  const prev = process.env.JWT_SECRET;
  const key = 'prescription/2026/12/0b6f6f6e-1111-4222-8333-444455556666.pdf';
  beforeAll(() => {
    process.env.JWT_SECRET = randomBytes(24).toString('hex');
  });
  afterAll(() => {
    process.env.JWT_SECRET = prev;
    setLegacyDocumentStorage(null);
  });
  const as = <T>(userId: string | undefined, fn: () => T) =>
    correlationStorage.run({ correlationId: 'c', userId }, fn);

  it('a reference becomes the storage key and leaves the legacy column empty', () => {
    const args: any = { data: { fileUrl: makeDocRef('u1', key), fileName: 'a' } };
    as('u1', () => resolveDocumentRefs('create', args));
    expect(args.data.fileUrl).toBeNull();
    expect(args.data.fileUrlStorageKey).toBe(key);
    expect(args.data.fileName).toBe('a');
  });

  it('works for upsert (create and update), createMany, and spread DTOs', () => {
    const ref = makeDocRef('u1', key);
    const up: any = { create: { rdbCertificate: ref }, update: { pharmacyLicense: ref } };
    as('u1', () => resolveDocumentRefs('upsert', up));
    expect(up.create.rdbCertificateStorageKey).toBe(key);
    expect(up.update.pharmacyLicenseStorageKey).toBe(key);
    const many: any = { data: [{ attachmentUrl: ref }, { attachmentUrl: 'data:x' }] };
    as('u1', () => resolveDocumentRefs('createMany', many));
    expect(many.data[0].attachmentUrlStorageKey).toBe(key);
    expect(many.data[1].attachmentUrl).toBe('data:x');
  });

  it("another user's reference, a forged one, or no signed-in user is a 400", () => {
    const ref = makeDocRef('u1', key);
    for (const [who, value] of [
      ['u2', ref],
      ['u1', ref.replace('prescription/', 'license/')],
      ['u1', `${ref.slice(0, 20)}AAAA${ref.slice(24)}`],
      [undefined, ref],
    ] as const) {
      const args: any = { data: { fileUrl: value } };
      expect(() => as(who, () => resolveDocumentRefs('update', args))).toThrow(/Invalid document reference/);
    }
  });

  it('plain values and non-write operations are untouched', () => {
    const a: any = { data: { fileUrl: 'data:application/pdf;base64,AAAA' } };
    resolveDocumentRefs('create', a);
    expect(a.data.fileUrl).toMatch(/^data:/);
    const r: any = { where: { fileUrl: makeDocRef('u1', key) } };
    resolveDocumentRefs('findMany', r);
    expect(r.where.fileUrl).toMatch(/^evzdoc:/);
  });

  it('materialize turns an own reference back into the data URI; other values pass through', async () => {
    const s = new InMemoryDocumentStorage();
    setLegacyDocumentStorage(s);
    await s.put(key, PDF, { contentType: 'application/pdf' });
    const v = await materializeDocumentValue(makeDocRef('u1', key), 'u1');
    expect(v).toBe(`data:application/pdf;base64,${PDF.toString('base64')}`);
    expect(await materializeDocumentValue('plain text', 'u1')).toBe('plain text');
    expect(await materializeDocumentValue(undefined, 'u1')).toBeUndefined();
    await expect(materializeDocumentValue(makeDocRef('u1', key), 'u2')).rejects.toThrow();
    expect(() => verifyDocRef('evzdoc:v1:abc', 'u1')).toThrow();
  });
});
