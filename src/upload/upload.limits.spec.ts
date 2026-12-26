import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

const MB = 1024 * 1024;

describe('upload routes: size, type and count limits', () => {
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
  const http = () => request(app.getHttpServer());

  it('accepts a small allowed file', async () => {
    const res = await http()
      .post('/upload/prescription')
      .attach('file', Buffer.from('%PDF-1.4 x'), {
        filename: 'a.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    expect(res.body.fileType).toBe('application/pdf');
  });

  it.each([
    ['/upload/prescription', 10],
    ['/upload/license', 10],
    ['/upload/medication-image', 5],
    ['/upload/diagnostic-result', 20],
  ])(
    '%s refuses a file over %i MB with 413 before the handler',
    async (url, mb) => {
      const res = await http()
        .post(url)
        .attach('file', Buffer.alloc(mb * MB + 10, 1), {
          filename: 'big.png',
          contentType: 'image/png',
        })
        .expect(413);
      expect(res.body.statusCode).toBe(413);
    },
  );

  it('refuses a disallowed type with 400 (medication image must be an image)', async () => {
    const res = await http()
      .post('/upload/medication-image')
      .attach('file', Buffer.from('x'), {
        filename: 'a.pdf',
        contentType: 'application/pdf',
      })
      .expect(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('refuses more than one file', async () => {
    await http()
      .post('/upload/prescription')
      .attach('file', Buffer.from('a'), {
        filename: 'a.png',
        contentType: 'image/png',
      })
      .attach('file', Buffer.from('b'), {
        filename: 'b.png',
        contentType: 'image/png',
      })
      .expect((r) => expect([400, 413]).toContain(r.status));
  });
});
