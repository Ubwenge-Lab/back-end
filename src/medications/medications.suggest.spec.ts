import 'reflect-metadata';
import { MedicationsService, rankSuggestions } from './medications.service';
import { MedicationsController } from './medications.controller';

function make(stocked: any[] = [], registry: any[] = []) {
  const med = jest.fn().mockResolvedValue(stocked);
  const reg = jest.fn().mockResolvedValue(registry);
  const prisma: any = {
    medication: { findMany: med },
    medicationRegistry: { findMany: reg },
  };
  const svc = new MedicationsService(prisma, {} as any, {} as any, {} as any);
  return { svc, med, reg };
}

describe('medicine suggest', () => {
  it('returns empty list below 2 chars or above 60 without hitting the DB', async () => {
    const { svc, med, reg } = make();
    for (const q of ['', ' a ', 'a', undefined, 123, 'x'.repeat(61)]) {
      expect(await svc.suggest(q)).toEqual({ suggestions: [] });
    }
    expect(med).not.toHaveBeenCalled();
    expect(reg).not.toHaveBeenCalled();
  });

  it('ranks prefix, then word-prefix, then contains', () => {
    const out = rankSuggestions(
      [
        { text: 'Co-Paracetamol', kind: 'medicine', medicationId: '3' },
        { text: 'Zeparacet', kind: 'medicine', medicationId: '2' },
        { text: 'Paracetamol', kind: 'medicine', medicationId: '1' },
        { text: 'Cold Paracetamol', kind: 'medicine', medicationId: '4' },
      ],
      'para',
    );
    expect(out.map((s) => s.text)).toEqual([
      'Paracetamol',
      'Co-Paracetamol',
      'Cold Paracetamol',
      'Zeparacet',
    ]);
  });

  it('dedupes case-insensitively; stocked beats registry', () => {
    const out = rankSuggestions(
      [
        { text: 'PARACETAMOL', kind: 'registry' },
        { text: 'paracetamol', kind: 'medicine', medicationId: 'a' },
        { text: 'Paracetamol', kind: 'medicine', medicationId: 'b' },
      ],
      'para',
    );
    expect(out).toEqual([
      { text: 'paracetamol', kind: 'medicine', medicationId: 'a' },
    ]);
  });

  it('caps at 8', () => {
    const c = Array.from({ length: 30 }, (_, i) => ({
      text: `Parax${i}`,
      kind: 'registry' as const,
    }));
    expect(rankSuggestions(c, 'para')).toHaveLength(8);
  });

  it('returns only text/kind/medicationId even if rows carry more', async () => {
    const { svc } = make(
      [
        {
          id: 'm1',
          name: 'Paracetamol',
          chemicalName: 'Acetaminophen',
          price: 5,
          quantity: 9,
          pharmacyId: 'p',
        },
      ],
      [
        {
          genericName: 'Paracetamol Forte',
          registrationNumber: 'R1',
          brandName: 'B',
        },
      ],
    );
    const { suggestions } = await svc.suggest('para');
    for (const s of suggestions) {
      expect(
        Object.keys(s).every((k) =>
          ['text', 'kind', 'medicationId'].includes(k),
        ),
      ).toBe(true);
    }
    expect(suggestions.find((s) => s.kind === 'registry')).toEqual({
      text: 'Paracetamol Forte',
      kind: 'registry',
    });
    expect(JSON.stringify(suggestions)).not.toMatch(
      /price|quantity|pharmacy|R1/,
    );
  });

  it('passes q as a parameterised contains value and filters approved/active/in-stock', async () => {
    const { svc, med, reg } = make();
    const q = `50%_';--`;
    await svc.suggest(`  ${q} `);
    const where = med.mock.calls[0][0].where;
    expect(where.OR[0].name).toEqual({ contains: q, mode: 'insensitive' });
    expect(where.quantity).toEqual({ gt: 0 });
    expect(where.pharmacy).toEqual({ status: 'APPROVED' });
    expect(where.branch).toEqual({ isActive: true });
    expect(med.mock.calls[0][0].select).toEqual({
      id: true,
      name: true,
      chemicalName: true,
    });
    expect(reg.mock.calls[0][0].where.genericName).toEqual({
      contains: q,
      mode: 'insensitive',
    });
    expect(reg.mock.calls[0][0].select).toEqual({ genericName: true });
  });

  it('route is throttled 60/min and cacheable', () => {
    const h = MedicationsController.prototype.suggest;
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', h)).toBe(60);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', h)).toBe(60000);
    const headers = Reflect.getMetadata('__headers__', h);
    expect(headers).toEqual([
      { name: 'Cache-Control', value: 'public, max-age=60' },
    ]);
  });
});
