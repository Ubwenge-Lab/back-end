import { BadRequestException } from '@nestjs/common';
import {
  assertProviderTxMatches,
  toMinorUnits,
} from './provider-verification.util';

const expected = {
  txRef: 'EVZ-ORD-1-uuid',
  amount: 100000,
  currency: 'RWF',
  payerEmail: 'Alice@Example.com',
};
const good = () => ({
  data: {
    status: 'successful',
    tx_ref: 'EVZ-ORD-1-uuid',
    amount: 100000,
    currency: 'RWF',
    customer: { email: 'alice@example.com' },
  },
});
const run = (v: any, e = expected) =>
  assertProviderTxMatches(e, v, { paymentId: 'p1' });

describe('assertProviderTxMatches (Daybreak C3)', () => {
  it('accepts a fully matching transaction (email case-insensitive)', () => {
    expect(() => run(good())).not.toThrow();
  });

  it('rejects an unrelated RWF 1 successful transaction for a RWF 100,000 payment', () => {
    const v = good();
    v.data.amount = 1;
    v.data.tx_ref = 'someone-elses-ref';
    expect(() => run(v)).toThrow(BadRequestException);
  });

  it.each([
    ['amount', (d: any) => (d.amount = 99999)],
    ['currency', (d: any) => (d.currency = 'USD')],
    ['tx_ref', (d: any) => (d.tx_ref = 'other')],
    ['customer', (d: any) => (d.customer.email = 'mallory@example.com')],
    ['status', (d: any) => (d.status = 'failed')],
  ])('rejects a %s mismatch on its own', (_n, mutate) => {
    const v = good();
    mutate(v.data);
    expect(() => run(v)).toThrow(BadRequestException);
  });

  it.each(['amount', 'currency', 'tx_ref', 'customer', 'status'])(
    'rejects when the provider omits %s (missing is never a match)',
    (field) => {
      const v: any = good();
      delete v.data[field];
      expect(() => run(v)).toThrow(BadRequestException);
    },
  );

  it('rejects when the local payment has no stored tx_ref', () => {
    expect(() => run(good(), { ...expected, txRef: null })).toThrow(
      BadRequestException,
    );
  });

  it('rejects when the payer email is unknown locally', () => {
    expect(() => run(good(), { ...expected, payerEmail: null })).toThrow(
      BadRequestException,
    );
  });

  it('rejects an empty/absent provider payload', () => {
    expect(() => run(undefined)).toThrow(BadRequestException);
    expect(() => run({})).toThrow(BadRequestException);
  });

  it('does not tell the caller which field failed', () => {
    const v = good();
    v.data.amount = 1;
    expect(() => run(v)).toThrow('Provider transaction does not match');
  });

  it('compares in integer minor units', () => {
    expect(toMinorUnits(1000)).toBe(toMinorUnits('1000.00'));
    expect(toMinorUnits(999.999)).toBeNull(); // sub-minor-unit is not a match
    expect(toMinorUnits(0.1 + 0.2)).toBe(30); // float noise tolerated
    expect(toMinorUnits(NaN)).toBeNull();
    expect(toMinorUnits(-5)).toBeNull();
  });
});
