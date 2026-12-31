import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { buildCorsOptions, CORS_MAX_AGE_SECONDS } from './cors.config';

@Controller('ping')
class PingController {
  @Get()
  ping() {
    return { ok: true };
  }
}

describe('CORS config', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [PingController],
    }).compile();
    app = mod.createNestApplication();
    app.enableCors(buildCorsOptions('https://app.example.org'));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('caches preflight responses (Access-Control-Max-Age)', async () => {
    const res = await request(app.getHttpServer())
      .options('/ping')
      .set('Origin', 'https://app.example.org')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-max-age']).toBe(
      String(CORS_MAX_AGE_SECONDS),
    );
    expect(res.headers['access-control-allow-origin']).toBe(
      'https://app.example.org',
    );
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('still rejects unknown origins (no allow-origin header)', async () => {
    const res = await request(app.getHttpServer())
      .options('/ping')
      .set('Origin', 'https://evil.example.com')
      .set('Access-Control-Request-Method', 'GET');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('keeps the existing allow-list and methods', () => {
    const o = buildCorsOptions('https://a.org,https://b.org');
    expect(o.origin).toEqual(
      expect.arrayContaining([
        'https://a.org',
        'https://b.org',
        'http://localhost:3000',
      ]),
    );
    expect(o.credentials).toBe(true);
    expect(CORS_MAX_AGE_SECONDS).toBe(600);
    expect(o.exposedHeaders).toEqual(
      expect.arrayContaining(['X-Total-Count', 'X-Next-Cursor']),
    );
  });
});
