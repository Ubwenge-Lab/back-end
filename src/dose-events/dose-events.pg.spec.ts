/**
 * Real-Postgres check of the dose log. Skipped unless DOSE_PG_SPEC_URL points at a
 * SCRATCH database with the migrations applied.
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'crypto';
import { DoseEventsService } from './dose-events.service';

const url = process.env.DOSE_PG_SPEC_URL;
const d = url ? describe : describe.skip;

d('dose events (real Postgres)', () => {
  let prisma: PrismaClient;
  let svc: DoseEventsService;
  const sfx = randomBytes(4).toString('hex');
  const users: string[] = [];
  const NOW = new Date();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    svc = new DoseEventsService(prisma as any);
    for (const t of ['a', 'b']) {
      const u = await prisma.user.create({
        data: {
          email: `dose-${t}-${sfx}@example.test`,
          password: 'x',
          role: 'PATIENT' as any,
          isVerified: true,
        },
      });
      users.push(u.id);
    }
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.$disconnect();
  });

  it('upserts idempotently and keeps users apart', async () => {
    const rid = randomUUID();
    const at = new Date(NOW.getTime() - 3600_000).toISOString();
    const a = await svc.record(users[0], {
      reminderId: rid,
      scheduledAt: at,
      status: 'TAKEN' as any,
    });
    const b = await svc.record(users[0], {
      reminderId: rid,
      scheduledAt: at,
      status: 'SKIPPED' as any,
    });
    expect(b.id).toBe(a.id);
    expect(b.status).toBe('SKIPPED');
    await svc.record(users[1], {
      reminderId: rid,
      scheduledAt: at,
      status: 'TAKEN' as any,
    });
    expect(await prisma.doseEvent.count({ where: { reminderId: rid } })).toBe(
      2,
    );
    const concurrent = await Promise.all(
      [1, 2, 3, 4].map(() =>
        svc.record(users[0], {
          reminderId: rid,
          scheduledAt: at,
          status: 'TAKEN' as any,
        }),
      ),
    );
    expect(new Set(concurrent.map((c) => c.id)).size).toBe(1);
  });

  it('lists and summarises only the owner rows', async () => {
    const from = new Date(NOW.getTime() - 86400_000).toISOString();
    const to = new Date(NOW.getTime() + 86400_000).toISOString();
    const page = await svc.list(users[0], from, to, { take: 10 });
    expect(page.items.every((r) => r.id)).toBe(true);
    expect(page.total).toBe(1);
  });

  it('is removed when the user is deleted (cascade)', async () => {
    expect(await prisma.doseEvent.count({ where: { userId: users[1] } })).toBe(
      1,
    );
    await prisma.user.delete({ where: { id: users[1] } });
    expect(await prisma.doseEvent.count({ where: { userId: users[1] } })).toBe(
      0,
    );
    users.pop();
  });
});
