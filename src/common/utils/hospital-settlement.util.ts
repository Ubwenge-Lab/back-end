import { PaymentStatus, Prisma } from '@prisma/client';
import { splitInsuredAmount } from './insurance-coverage.util';

/**
 * Settlement of an insured hospital invoice has two independent halves:
 * the patient's own share (HospitalPayment rows on the mirror core invoice)
 * and the insurer's share (InsuranceClaim PAID). The hospital invoice is PAID
 * only when both are done.
 */
export async function isPatientShareSettled(
  tx: Prisma.TransactionClient,
  invoice: {
    appointmentId: string | null;
    totalAmount: Prisma.Decimal | number;
    insuranceCovered: boolean;
    patientCoverage: unknown;
  },
): Promise<boolean> {
  const total = Number(invoice.totalAmount);
  const patientShare = invoice.insuranceCovered
    ? splitInsuredAmount(total, invoice.patientCoverage).patientShare
    : total;
  if (patientShare <= 0.01) return true;
  if (!invoice.appointmentId) return false;

  const core = await tx.invoice.findFirst({
    where: { appointmentId: invoice.appointmentId },
    select: { id: true },
  });
  if (!core) return false;

  const paid = await tx.hospitalPayment.aggregate({
    where: { invoiceId: core.id, status: PaymentStatus.COMPLETED },
    _sum: { amount: true },
  });
  return Number(paid._sum.amount ?? 0) + 0.01 >= patientShare;
}
