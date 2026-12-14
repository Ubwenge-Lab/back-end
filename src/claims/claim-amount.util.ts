import { ClaimStatus, Prisma } from '@prisma/client';
import { splitInsuredAmount } from '../common/utils/insurance-coverage.util';

/**
 * An insured invoice can grow after its claim was created (daily bed charges,
 * supplies, prescription drugs). While the claim is still PENDING (not yet
 * reconciled) keep its amount equal to the insurer's share of the current
 * total. No-op for cash invoices, missing claims and settled claims.
 */
export async function refreshPendingClaimAmount(
  tx: Prisma.TransactionClient,
  invoiceId: string,
): Promise<void> {
  const invoice = await tx.hospitalInvoice.findUnique({
    where: { id: invoiceId },
    select: {
      totalAmount: true,
      insuranceCovered: true,
      patient: { select: { insuranceCoverage: true } },
      insuranceClaim: { select: { id: true, status: true } },
    },
  });
  if (
    !invoice?.insuranceCovered ||
    invoice.insuranceClaim?.status !== ClaimStatus.PENDING
  ) {
    return;
  }
  const claimAmount = splitInsuredAmount(
    Number(invoice.totalAmount),
    invoice.patient.insuranceCoverage,
  ).covered;
  await tx.insuranceClaim.updateMany({
    where: { id: invoice.insuranceClaim.id, status: ClaimStatus.PENDING },
    data: { claimAmount },
  });
}
