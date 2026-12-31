import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DoseEventsService } from './dose-events.service';

const NOW = new Date('2026-12-31T10:00:00.000Z');
const RID = '3f0c6a52-6a1e-4c1f-9d5e-0a7b1d2c3e4f';

/** Tiny in-memory stand-in honouring the unique key, so idempotency is really exercised. */
function build() {
  const rows: any[] = [];
  let n = 0;
  const prisma: any = {
    doseEvent: {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const k = where.userId_reminderId_scheduledAt;
        const hit = rows.find(
          (r) =>
            r.userId === k.userId &&
            r.reminderId === k.reminderId &&
            r.scheduledAt.getTime() === k.scheduledAt.getTime(),
        );
        if (hit) return Object.assign(hit, update);
        const row = { id: `id${String(++n).padStart(3, '0')}`, ...create };
        rows.push(row);
        return row;
      }),
      findMany: jest.fn(async ({ where, take, cursor, skip }: any) => {
        let out = rows
          .filter(
            (r) =>
              r.userId === where.userId &&
              r.scheduledAt >= where.scheduledAt.gte &&
              r.scheduledAt < where.scheduledAt.lt,
          )
          .sort(
            (a, b) => b.scheduledAt - a.scheduledAt || (a.id < b.id ? 1 : -1),
          );
        if (cursor)
          out = out.slice(
            out.findIndex((r) => r.id === cursor.id) + (skip ?? 0),
          );
        return out.slice(0, take);
      }),
      count: jest.fn(
        async ({ where }: any) =>
          rows.filter(
            (r) =>
              r.userId === where.userId &&
              r.scheduledAt >= where.scheduledAt.gte &&
              r.scheduledAt < where.scheduledAt.lt,
          ).length,
      ),
    },
  };
  return { svc: new DoseEventsService(prisma), prisma, rows };
}

const dto = (o: any = {}) => ({
  reminderId: RID,
  scheduledAt: '2026-12-31T06:00:00.000Z',
  status: 'TAKEN' as any,
  ...o,
});

describe('DoseEventsService.record', () => {
  it('is idempotent on (user, reminder, scheduledAt): a retry makes no second row', async () => {
    const { svc, rows } = build();
    const a = await svc.record('u1', dto(), NOW);
    const b = await svc.record('u1', dto(), NOW);
    expect(rows).toHaveLength(1);
    expect(b.id).toBe(a.id);
  });

  it('a changed status overwrites the same slot', async () => {
    const { svc, rows } = build();
    await svc.record('u1', dto(), NOW);
    const b = await svc.record('u1', dto({ status: 'SKIPPED' }), NOW);
    expect(rows).toHaveLength(1);
    expect(b.status).toBe('SKIPPED');
  });

  it('keeps users apart and different times apart', async () => {
    const { svc, rows } = build();
    await svc.record('u1', dto(), NOW);
    await svc.record('u2', dto(), NOW);
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-31T09:00:00.000Z' }),
      NOW,
    );
    expect(rows).toHaveLength(3);
  });

  it('stores only the minimal fields', async () => {
    const { svc, rows } = build();
    await svc.record('u1', dto(), NOW);
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        'id',
        'recordedAt',
        'reminderId',
        'scheduledAt',
        'status',
        'userId',
      ].sort(),
    );
  });

  it('uses the offline recordedAt but refuses the future and bad dates', async () => {
    const { svc } = build();
    const ok = await svc.record(
      'u1',
      dto({ recordedAt: '2026-12-31T06:03:00.000Z' }),
      NOW,
    );
    expect(ok.recordedAt.toISOString()).toBe('2026-12-31T06:03:00.000Z');
    await expect(
      svc.record('u1', dto({ recordedAt: '2027-01-02T00:00:00.000Z' }), NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.record('u1', dto({ scheduledAt: 'nope' }), NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('bounds scheduledAt to 60 days back and 1 day ahead', async () => {
    const { svc } = build();
    await expect(
      svc.record('u1', dto({ scheduledAt: '2026-10-01T06:00:00.000Z' }), NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.record('u1', dto({ scheduledAt: '2027-01-05T06:00:00.000Z' }), NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.record('u1', dto({ scheduledAt: '2026-11-15T06:00:00.000Z' }), NOW),
    ).resolves.toBeDefined();
  });

  it('turns a missing table (migration not applied) into 404', async () => {
    const { svc, prisma } = build();
    prisma.doseEvent.upsert.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('x', {
        code: 'P2021',
        clientVersion: 'x',
      }),
    );
    await expect(svc.record('u1', dto(), NOW)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('does not hide other database errors', async () => {
    const { svc, prisma } = build();
    prisma.doseEvent.upsert.mockRejectedValue(new Error('down'));
    await expect(svc.record('u1', dto(), NOW)).rejects.toThrow('down');
  });
});

describe('DoseEventsService.list', () => {
  it('is owner-scoped, ranged, and pages with a cursor', async () => {
    const { svc } = build();
    for (const h of ['06', '07', '08'])
      await svc.record(
        'u1',
        dto({ scheduledAt: `2026-12-31T${h}:00:00.000Z` }),
        NOW,
      );
    await svc.record('u2', dto(), NOW);
    const p1 = await svc.list(
      'u1',
      '2026-12-31T00:00:00Z',
      '2027-01-01T00:00:00Z',
      { take: 2 },
    );
    expect(p1.items).toHaveLength(2);
    expect(p1.total).toBe(3);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await svc.list(
      'u1',
      '2026-12-31T00:00:00Z',
      '2027-01-01T00:00:00Z',
      { take: 2, cursor: p1.nextCursor! },
    );
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
    expect([...p1.items, ...p2.items].every((r) => r.status)).toBe(true);
  });

  it('rejects inverted and over-long ranges', async () => {
    const { svc } = build();
    await expect(
      svc.list('u1', '2026-12-31T00:00:00Z', '2026-12-30T00:00:00Z', {
        take: 10,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.list('u1', '2026-01-01T00:00:00Z', '2026-12-31T00:00:00Z', {
        take: 10,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.list('u1', 'x', 'y', { take: 10 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('DoseEventsService.summary', () => {
  it('counts taken and skipped for a Kigali day only', async () => {
    const { svc } = build();
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-31T06:00:00.000Z' }),
      NOW,
    );
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-31T08:00:00.000Z', status: 'SKIPPED' }),
      NOW,
    );
    // 2026-12-30 23:30 UTC is already 31 Dec 01:30 in Kigali (+02:00)
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-30T23:30:00.000Z' }),
      NOW,
    );
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-30T21:00:00.000Z' }),
      NOW,
    ); // 30 Dec 23:00 Kigali
    await svc.record('u2', dto(), NOW);
    const s = await svc.summary('u1', '2026-12-31', 'day');
    expect(s).toMatchObject({ period: 'day', taken: 2, skipped: 1 });
    expect(s.days).toEqual([{ date: '2026-12-31', taken: 2, skipped: 1 }]);
  });

  it('a week has 7 day buckets and no denominator', async () => {
    const { svc } = build();
    await svc.record(
      'u1',
      dto({ scheduledAt: '2026-12-31T06:00:00.000Z' }),
      NOW,
    );
    const s: any = await svc.summary('u1', '2026-12-28', 'week');
    expect(s.days).toHaveLength(7);
    expect(s.taken).toBe(1);
    expect(s).not.toHaveProperty('total');
    expect(s.days[3]).toEqual({ date: '2026-12-31', taken: 1, skipped: 0 });
  });

  it('rejects malformed or impossible dates', async () => {
    const { svc } = build();
    await expect(svc.summary('u1', 'tomorrow', 'day')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(svc.summary('u1', '2026-02-31', 'day')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});
