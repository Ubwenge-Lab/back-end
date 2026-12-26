import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
const pdf = Buffer.from('%PDF-1.7 test');
const dicom = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), Buffer.alloc(16)]);
const exe = Buffer.from('MZ\x90\x00 not an image');
const html = Buffer.from('<html><script>alert(1)</script></html>');

describe('upload routes: file content is checked by magic number', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [UploadController],
      providers: [UploadService],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => app?.close());
  const up = (url: string, body: Buffer, contentType: string) =>
    request(app.getHttpServer()).post(url).attach('file', body, { filename: 'f.bin', contentType });

  it.each([
    ['/upload/license', pdf, 'application/pdf', 'application/pdf'],
    ['/upload/license', png, 'image/png', 'image/png'],
    ['/upload/prescription', jpeg, 'image/jpeg', 'image/jpeg'],
    ['/upload/prescription', jpeg, 'image/jpg', 'image/jpeg'],
    ['/upload/medication-image', webp, 'image/webp', 'image/webp'],
    ['/upload/diagnostic-result', pdf, 'application/pdf', 'application/pdf'],
    ['/upload/diagnostic-result', dicom, 'application/dicom', 'application/dicom'],
    ['/upload/diagnostic-result', dicom, 'application/octet-stream', 'application/dicom'],
  ])('%s accepts real %s content and labels it by its bytes', async (url, body, declared, proven) => {
    const res = await up(url, body, declared).expect(201);
    expect(res.body.url.startsWith(`data:${proven};base64,`)).toBe(true);
  });

  it.each([
    ['/upload/license', exe, 'image/png'],
    ['/upload/license', html, 'application/pdf'],
    ['/upload/prescription', exe, 'application/pdf'],
    ['/upload/medication-image', pdf, 'image/png'],
    ['/upload/license', png, 'application/pdf'], // declared type contradicts the bytes
    ['/upload/diagnostic-result', exe, 'application/octet-stream'],
    ['/upload/diagnostic-result', Buffer.alloc(200), 'application/dicom'],
    ['/upload/license', Buffer.alloc(0), 'application/pdf'],
  ])('%s refuses a file whose bytes are not what it claims (400)', async (url, body, declared) => {
    const res = await up(url, body, declared);
    expect(res.status).toBe(400);
  });

  it('DICOM is only accepted on the diagnostic route', async () => {
    await up('/upload/license', dicom, 'application/dicom').expect(400);
  });
});
