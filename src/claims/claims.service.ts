import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ClaimsFilterDto } from './dto/claims-filter.dto';
import { ReconcileClaimDto } from './dto/reconcile-claim.dto';
import { Role } from '../common/constants/role.enum';
import { isPatientShareSettled } from '../common/utils/hospital-settlement.util';
import {
  ClaimStatus,
  HospitalBillingStatus,
  InvoiceStatus,
  PaymentMethod,
  PaymentStatus,
} from '@prisma/client';

@Injectable()
export class ClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Resolve the caller's tenant scope server-side. HOSPITAL_ADMIN is pinned to
   * their own hospital; only SUPER_ADMIN is unscoped (hospitalId undefined).
   */
  private async resolveHospitalScope(user: {
    sub: string;
    role: string;
  }): Promise<string | undefined> {
    if (user.role === Role.SUPER_ADMIN) return undefined;
    if (user.role !== Role.HOSPITAL_ADMIN) {
      throw new ForbiddenException('Not authorized to access claims.');
    }
    const hospital = await this.prisma.hospital.findUnique({
      where: { userId: user.sub },
    });
    if (!hospital) {
      throw new NotFoundException(
        'Hospital administrator does not have an associated hospital record.',
      );
    }
    return hospital.id;
  }

  async findAll(user: { sub: string; role: string }, filter: ClaimsFilterDto) {
    const whereClause: any = {};

    const hospitalId = await this.resolveHospitalScope(user);
    if (hospitalId) {
      whereClause.invoice = { hospitalId };
    }

    if (filter.provider) {
      whereClause.provider = {
        equals: filter.provider,
        mode: 'insensitive',
      };
    }

    if (filter.status) {
      whereClause.status = filter.status.toUpperCase() as ClaimStatus;
    }

    return this.prisma.insuranceClaim.findMany({
      where: whereClause,
      include: {
        invoice: {
          include: {
            patient: {
              select: {
                firstName: true,
                lastName: true,
                mrn: true,
                insurancePolicy: true,
                insuranceMemberId: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  async reconcile(
    user: { sub: string; role: string; email?: string },
    claimId: string,
    dto: ReconcileClaimDto,
  ) {
    const { settledAmount } = dto;

    if (settledAmount < 0) {
      throw new BadRequestException('Settled amount cannot be negative.');
    }

    // Daybreak C2: ownership is enforced in the query itself, through the
    // claim's invoice. Out-of-scope IDs are indistinguishable from missing.
    const scopeHospitalId = await this.resolveHospitalScope(user);

    const result = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.insuranceClaim.findFirst({
        where: {
          id: claimId,
          ...(scopeHospitalId && { invoice: { hospitalId: scopeHospitalId } }),
        },
        include: {
          invoice: {
            include: { patient: { select: { insuranceCoverage: true } } },
          },
        },
      });

      if (!claim) {
        throw new NotFoundException('Insurance claim not found.');
      }

      if (claim.status === ClaimStatus.PAID) {
        throw new BadRequestException(
          'This claim has already been fully reconciled and settled.',
        );
      }

      const claimAmount = Number(claim.claimAmount);
      let nextClaimStatus: ClaimStatus;
      let nextBillingStatus: HospitalBillingStatus;
      let difference = 0;

      if (settledAmount >= claimAmount) {
        nextClaimStatus = ClaimStatus.PAID;
        nextBillingStatus = HospitalBillingStatus.PAID;
        difference = 0;
      } else if (settledAmount === 0) {
        nextClaimStatus = ClaimStatus.REJECTED;
        nextBillingStatus = HospitalBillingStatus.PARTIAL;
        difference = claimAmount;
      } else {
        nextClaimStatus = ClaimStatus.PARTIAL;
        nextBillingStatus = HospitalBillingStatus.PARTIAL;
        difference = claimAmount - settledAmount;
      }

      // The insurer's half is settled, but the invoice is PAID only when the
      // patient's own share is settled too. Otherwise it keeps its current
      // status (INSURANCE_PENDING) until the patient pays.
      if (
        nextBillingStatus === HospitalBillingStatus.PAID &&
        claim.invoice.paymentStatus !== HospitalBillingStatus.PAID
      ) {
        const patientSettled = await isPatientShareSettled(tx, {
          appointmentId: claim.invoice.appointmentId,
          totalAmount: claim.invoice.totalAmount,
          insuranceCovered: claim.invoice.insuranceCovered,
          patientCoverage: claim.invoice.patient.insuranceCoverage,
        });
        if (!patientSettled) {
          nextBillingStatus = claim.invoice.paymentStatus;
        }
      }

      // Conditional write: a concurrent reconcile cannot settle it twice.
      const { count } = await tx.insuranceClaim.updateMany({
        where: { id: claimId, status: { not: ClaimStatus.PAID } },
        data: {
          settledAmount,
          difference,
          status: nextClaimStatus,
        },
      });
      if (count !== 1) {
        throw new BadRequestException(
          'This claim has already been fully reconciled and settled.',
        );
      }
      const updatedClaim = await tx.insuranceClaim.findUniqueOrThrow({
        where: { id: claimId },
      });

      await tx.hospitalInvoice.update({
        where: { id: claim.invoiceId },
        data: {
          paymentStatus: nextBillingStatus,
        },
      });

      if (
        nextBillingStatus === HospitalBillingStatus.PAID &&
        claim.invoice.appointmentId
      ) {
        await tx.invoice.updateMany({
          where: { appointmentId: claim.invoice.appointmentId },
          data: { status: InvoiceStatus.PAID },
        });
      }

      return {
        success: true,
        message:
          nextClaimStatus === ClaimStatus.PARTIAL
            ? `Claim reconciled. Underpayment detected: ${difference} RWF logged.`
            : 'Claim successfully reconciled and fully paid.',
        claim: updatedClaim,
        invoiceBillingStatus: nextBillingStatus,
        previousStatus: claim.status,
        hospitalId: claim.invoice.hospitalId,
      };
    });

    const { previousStatus, hospitalId, ...response } = result;
    await this.auditService.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action: 'CLAIM_RECONCILED',
      targetType: 'InsuranceClaim',
      targetId: claimId,
      metadata: {
        hospitalId,
        previousStatus,
        newStatus: response.claim.status,
        settledAmount,
      },
    });
    return response;
  }
}
