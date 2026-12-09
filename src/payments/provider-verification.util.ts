import { BadRequestException, Logger } from '@nestjs/common';

/**
 * Daybreak C3: a provider transaction only settles a local payment if it is
 * semantically bound to it. "status: successful" alone proves nothing: it can
 * be any unused successful transaction (e.g. RWF 1) substituted for a
 * RWF 100,000 order.
 *
 * Every field is mandatory. A missing field is a rejection, never a match.
 */
export interface ExpectedProviderTx {
  txRef: string | null | undefined;
  /** Local amount in major units (RWF has no minor unit; compared as integers x100). */
  amount: number | string;
  currency: string;
  payerEmail: string | null | undefined;
}

const logger = new Logger('ProviderVerification');

/** Integer minor units, so 1000 vs 1000.00 compare equal and 999.999 does not. */
export function toMinorUnits(amount: unknown): number | null {
  const n = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(n) || n < 0) return null;
  const minor = n * 100;
  const rounded = Math.round(minor);
  // Reject sub-minor-unit amounts (e.g. 999.999) instead of rounding them
  // into a match; tolerance only absorbs float representation noise.
  if (Math.abs(minor - rounded) > 1e-6) return null;
  return rounded;
}

export function assertProviderTxMatches(
  expected: ExpectedProviderTx,
  verification: any,
  context: { paymentId: string },
): void {
  const d = verification?.data;
  const fail = (reason: string): never => {
    // Reason is logged for operators; the caller learns nothing about which
    // field to adjust.
    logger.warn(
      `Provider verification rejected for payment ${context.paymentId}: ${reason}`,
    );
    throw new BadRequestException(
      'Provider transaction does not match this payment',
    );
  };

  if (!d || d.status !== 'successful') return fail('status not successful');

  if (!expected.txRef) return fail('no local tx_ref stored');
  if (!d.tx_ref || d.tx_ref !== expected.txRef) return fail('tx_ref mismatch');

  const want = toMinorUnits(expected.amount);
  const got = toMinorUnits(d.amount);
  if (want === null || got === null || want !== got) {
    return fail('amount mismatch');
  }

  if (
    !d.currency ||
    String(d.currency).toUpperCase() !== expected.currency.toUpperCase()
  ) {
    return fail('currency mismatch');
  }

  const providerEmail = d.customer?.email;
  if (
    !providerEmail ||
    !expected.payerEmail ||
    String(providerEmail).trim().toLowerCase() !==
      String(expected.payerEmail).trim().toLowerCase()
  ) {
    return fail('customer mismatch');
  }
}
