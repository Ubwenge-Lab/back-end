import { Prisma } from '@prisma/client';
import { sumRevenueByDate } from './super-admin.service';

describe('sumRevenueByDate', () => {
  it('adds Prisma Decimal amounts numerically (regression: string concatenation)', () => {
    const day = new Date('2026-12-01T10:00:00Z');
    const out = sumRevenueByDate([
      { amount: new Prisma.Decimal('1000.00'), createdAt: day },
      { amount: new Prisma.Decimal('2500.00'), createdAt: day },
    ]);
    expect(out).toEqual({ '2026-12-01': 3500 });
    expect(typeof out['2026-12-01']).toBe('number');
  });

  it('groups by day and avoids float drift', () => {
    const out = sumRevenueByDate([
      {
        amount: new Prisma.Decimal('0.10'),
        createdAt: new Date('2026-12-01T01:00:00Z'),
      },
      {
        amount: new Prisma.Decimal('0.20'),
        createdAt: new Date('2026-12-01T23:00:00Z'),
      },
      { amount: '5.50', createdAt: new Date('2026-12-02T00:00:00Z') },
      { amount: 7, createdAt: new Date('2026-12-02T12:00:00Z') },
    ]);
    expect(out).toEqual({ '2026-12-01': 0.3, '2026-12-02': 12.5 });
  });

  it('returns an empty object for no payments', () => {
    expect(sumRevenueByDate([])).toEqual({});
  });
});
