import {
  normalizeCoveragePct,
  splitInsuredAmount,
} from './insurance-coverage.util';

describe('insurance coverage invariants (Daybreak C4)', () => {
  describe('normalizeCoveragePct', () => {
    it.each([
      [250, 100],
      [-30, 0],
      [50, 50],
      [0, 0],
      [100, 100],
      [NaN, 0],
      [Infinity, 0],
      [undefined, 0],
      [null, 0],
      ['80', 80],
      ['abc', 0],
    ])('%p -> %p', (input, expected) => {
      expect(normalizeCoveragePct(input)).toBe(expected);
    });
  });

  describe('splitInsuredAmount', () => {
    it('a RWF 1,000 order with 250% stored coverage never yields a negative payable', () => {
      const r = splitInsuredAmount(1000, 250);
      expect(r.patientShare).toBe(0);
      expect(r.covered).toBe(1000);
    });

    it('negative stored coverage cannot inflate the patient share', () => {
      const r = splitInsuredAmount(1000, -50);
      expect(r.covered).toBe(0);
      expect(r.patientShare).toBe(1000);
    });

    it('covered + patientShare always equals the total', () => {
      for (const pct of [0, 33.3, 50, 80, 100, 250, -10]) {
        const r = splitInsuredAmount(1000, pct);
        expect(r.covered + r.patientShare).toBeCloseTo(1000);
        expect(r.covered).toBeGreaterThanOrEqual(0);
        expect(r.patientShare).toBeGreaterThanOrEqual(0);
      }
    });

    it('treats a negative or non-finite total as zero', () => {
      expect(splitInsuredAmount(-500, 50)).toEqual({
        covered: 0,
        patientShare: 0,
        pct: 50,
      });
      expect(splitInsuredAmount(NaN, 50).patientShare).toBe(0);
    });
  });
});
