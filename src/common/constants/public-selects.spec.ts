import { PUBLIC_PHARMACY_SELECT } from './public-selects';

describe('PUBLIC_PHARMACY_SELECT', () => {
  it('exposes what clients need to show a pharmacy', () => {
    expect(PUBLIC_PHARMACY_SELECT).toMatchObject({
      id: true,
      name: true,
      phone: true,
      address: true,
      latitude: true,
      longitude: true,
    });
  });

  it.each([
    'userId',
    'rdbCertificate',
    'pharmacyLicense',
    'businessRegistration',
    'rejectionReason',
    'representativeName',
  ])('never selects %s', (k) => {
    expect(PUBLIC_PHARMACY_SELECT).not.toHaveProperty(k);
  });
});

describe('patient-facing services never include the full pharmacy row', () => {
  // Regression guard: `pharmacy: true` would return licence documents and the
  // owner's user id to patients. Use PUBLIC_PHARMACY_SELECT instead.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('path') as typeof import('path');
  it.each([
    'orders/orders.service.ts',
    'patients/patients.service.ts',
    'payments/payments.service.ts',
    'prescriptions/prescriptions.service.ts',
  ])('%s', (rel) => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
    expect(src).not.toMatch(/pharmacy:\s*true/);
    expect(src).toContain('PUBLIC_PHARMACY_SELECT');
  });
});
