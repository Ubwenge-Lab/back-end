/**
 * Insurance coverage invariants (Daybreak C4).
 *
 * Coverage is an adjudicated percentage. It must never be trusted as stored:
 * every billing path normalizes it here, so a bad value in the database can
 * never produce a negative payable or a covered amount above the total.
 */

/** Coerce any stored/received value to a finite percentage in [0, 100]. */
export function normalizeCoveragePct(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/**
 * Split an amount between insurer and patient.
 * Guarantees: 0 <= covered <= total and patientShare >= 0.
 */
export function splitInsuredAmount(
  total: number,
  coveragePct: unknown,
): { covered: number; patientShare: number; pct: number } {
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const pct = normalizeCoveragePct(coveragePct);
  const covered = Math.min(safeTotal, (safeTotal * pct) / 100);
  return { covered, patientShare: safeTotal - covered, pct };
}

/**
 * Billing fields for a NEW hospital invoice, derived from the patient's
 * insurance. Same rule as the consult invoice: covered only when the patient
 * has a provider and a coverage above 0. Cash patients stay UNPAID and claim-free.
 */
export function insuredInvoiceFields(patient: {
  insuranceProvider?: string | null;
  insuranceCoverage?: unknown;
}): { insuranceCovered: boolean; paymentStatus: 'INSURANCE_PENDING' | 'UNPAID' } {
  const covered =
    normalizeCoveragePct(patient.insuranceCoverage) > 0 &&
    !!patient.insuranceProvider;
  return {
    insuranceCovered: covered,
    paymentStatus: covered ? 'INSURANCE_PENDING' : 'UNPAID',
  };
}
