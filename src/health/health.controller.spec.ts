import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { HealthModule } from './health.module';

describe('Health endpoints', () => {
  let app: INestApplication;
  const prisma = { $queryRaw: jest.fn() };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [HealthModule] })
      .useMocker((token) => (token === PrismaService ? prisma : undefined))
      .compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterAll(() => app.close());

  it('live returns 200 without touching the database', async () => {
    prisma.$queryRaw.mockClear();
    await request(app.getHttpServer()).get('/api/health/live').expect(200, { status: 'ok' });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('ready returns 200 when the database answers', async () => {
    prisma.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    const res = await request(app.getHttpServer()).get('/api/health/ready').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.info.database.status).toBe('up');
  });

  it('ready returns 503 without leaking details when the ping fails', async () => {
    prisma.$queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED postgresql://u:pw@db:5432'));
    const res = await request(app.getHttpServer()).get('/api/health/ready').expect(503);
    expect(res.body.status).toBe('error');
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|postgresql|pw@/);
  });

  it('ready returns 503 when the ping hangs past the timeout', async () => {
    prisma.$queryRaw.mockReturnValue(new Promise(() => undefined));
    await request(app.getHttpServer()).get('/api/health/ready').expect(503);
  }, 10000);
});
