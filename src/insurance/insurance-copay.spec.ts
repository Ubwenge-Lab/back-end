import { InsuranceService } from './insurance.service';

describe('InsuranceService.calculateCoPay (Daybreak C4)', () => {
  const svc = new InsuranceService(
    { get: () => undefined } as any,
    {} as any,
    {} as any,
    {} as any,
  );

  it('250% coverage on a RWF 1,000 order cannot produce a negative payable', () => {
    const r = svc.calculateCoPay(1000, 250);
    expect(r.patientPayment).toBe(0);
    expect(r.insuranceCoverage).toBe(1000);
    expect(r.coveragePercentage).toBe(100);
  });

  it('normal coverage is unchanged', () => {
    expect(svc.calculateCoPay(1000, 80)).toEqual({
      subtotal: 1000,
      insuranceCoverage: 800,
      patientPayment: 200,
      coveragePercentage: 80,
    });
  });
});
