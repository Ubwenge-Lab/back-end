import {
  isPrescriptionExpired,
  prescriptionExpiresAt,
  prescriptionValidityDays,
} from './prescription-validity';

describe('prescription validity', () => {
  it('defaults to 7 days; env override must be a whole number 1..365', () => {
    expect(prescriptionValidityDays({})).toBe(7);
    expect(prescriptionValidityDays({ PRESCRIPTION_VALIDITY_DAYS: '14' })).toBe(
      14,
    );
    for (const bad of ['0', '-3', '366', 'abc', '1.5', '']) {
      expect(
        prescriptionValidityDays({ PRESCRIPTION_VALIDITY_DAYS: bad }),
      ).toBe(7);
    }
  });
  it('expires strictly after issue + days', () => {
    const issued = new Date('2026-12-23T10:00:00Z');
    expect(prescriptionExpiresAt(issued, 7)).toEqual(
      new Date('2026-12-30T10:00:00Z'),
    );
    expect(
      isPrescriptionExpired(issued, new Date('2026-12-30T10:00:00Z'), 7),
    ).toBe(false);
    expect(
      isPrescriptionExpired(issued, new Date('2026-12-30T10:00:01Z'), 7),
    ).toBe(true);
  });
});
