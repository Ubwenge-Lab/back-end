/**
 * How long a doctor/hospital-issued prescription can still be ordered.
 *
 * Owner decision (24 Dec 2026): valid for 7 days from issue. Override with the
 * env var PRESCRIPTION_VALIDITY_DAYS (whole days, 1..365; anything else falls
 * back to the default). Read on every call so tests and config changes apply
 * without a restart of the module graph.
 *
 * Only prescriptions with a doctor (source DOCTOR) expire here. Patient scans
 * (source SCAN) keep `expiresAt: null`; pharmacy medications carry their own
 * expiry handling.
 */
export const DEFAULT_PRESCRIPTION_VALIDITY_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export function prescriptionValidityDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.PRESCRIPTION_VALIDITY_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_PRESCRIPTION_VALIDITY_DAYS;
  const n = Number(raw);
  return n >= 1 && n <= 365 ? n : DEFAULT_PRESCRIPTION_VALIDITY_DAYS;
}

/** issuedAt (the row's createdAt for doctor prescriptions) + validity. */
export function prescriptionExpiresAt(
  issuedAt: Date,
  days: number = prescriptionValidityDays(),
): Date {
  return new Date(issuedAt.getTime() + days * DAY_MS);
}

export function isPrescriptionExpired(
  issuedAt: Date,
  now: Date = new Date(),
  days: number = prescriptionValidityDays(),
): boolean {
  return now.getTime() > prescriptionExpiresAt(issuedAt, days).getTime();
}

export const PRESCRIPTION_EXPIRED_MESSAGE =
  'This prescription has expired. Ask your doctor for a new one.';
