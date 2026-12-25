// backend/src/super-admin/super-admin.service.ts
// FIXED VERSION - Added getAllPatients and document preview methods

import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { VerificationSubjectType } from '@prisma/client';
import { VerificationReviewService } from '../verification/verification-review.service';
import { cleanText } from '../verification/verification.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { ListPage, toListPage } from '../common/utils/pagination';
import {
  ApprovePharmacyDto,
  RejectPharmacyDto,
  VerifyLocationDto,
} from './dto';

@Injectable()
export class SuperAdminService {
  private readonly logger = new Logger(SuperAdminService.name);

  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
    private emailService: EmailService,
    private verificationReview: VerificationReviewService,
  ) {}

  // ========================================
  // GET PLATFORM ANALYTICS
  // ========================================

  async getPlatformAnalytics() {
    const [
      totalPatients,
      totalPharmacies,
      approvedPharmacies,
      pendingPharmacies,
      totalOrders,
      completedOrders,
      totalRevenue,
      pendingBranches,
    ] = await Promise.all([
      this.prisma.patient.count(),
      this.prisma.pharmacy.count(),
      this.prisma.pharmacy.count({ where: { status: 'APPROVED' } }),
      this.prisma.pharmacy.count({ where: { status: 'PENDING' } }),
      this.prisma.order.count(),
      this.prisma.order.count({ where: { status: 'COMPLETED' } }),
      this.prisma.payment.aggregate({
        where: { status: 'COMPLETED' },
        _sum: { amount: true },
      }),
      this.prisma.branch.count({
        where: { branchStatus: { in: ['INVITED', 'PENDING'] } },
      }),
    ]);

    // Calculate platform revenue (monthly fees from pharmacies)
    const platformFee = 50; // $50 per pharmacy per month
    const platformRevenue = approvedPharmacies * platformFee;

    return {
      totalPatients,
      totalPharmacies,
      approvedPharmacies,
      pendingPharmacies,
      pendingBranches,
      totalOrders,
      completedOrders,
      totalRevenue: totalRevenue._sum.amount || 0,
      platformRevenue,
      platformFeePerPharmacy: platformFee,
    };
  }

  // ========================================
  // GET PENDING PHARMACIES
  // ========================================

  async getPendingPharmacies() {
    const rows = await this.prisma.pharmacy.findMany({
      where: { status: 'PENDING' },
      include: {
        user: {
          select: { email: true, createdAt: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    // Additive: required document slots accepted vs missing (derived from the verification module).
    const completeness = await this.verificationReview.completenessFor('PHARMACY', rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, documentCompleteness: completeness.get(r.id) }));
  }

  // ========================================
  // GET PENDING HOSPITALS (bounded list; newest first)
  // ========================================

  async getPendingHospitals(page: { take: number; cursor?: string }): Promise<ListPage<any>> {
    const where = { status: 'PENDING' as const };
    const [rows, total] = await Promise.all([
      this.prisma.hospital.findMany({
        where,
        // Explicit select: the legacy base64 document columns are never returned here.
        select: {
          id: true,
          name: true,
          representativeName: true,
          address: true,
          phone: true,
          licenseNumber: true,
          status: true,
          verificationStatus: true,
          createdAt: true,
          user: { select: { email: true, createdAt: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.hospital.count({ where }),
    ]);
    const result = toListPage(rows, page.take, total);
    const completeness = await this.verificationReview.completenessFor(
      'HOSPITAL',
      result.items.map((r) => r.id),
    );
    return {
      ...result,
      items: result.items.map((r) => ({ ...r, documentCompleteness: completeness.get(r.id) })),
    };
  }

  // ========================================
  // GET ALL PHARMACIES (with filters)
  // ========================================

  async getAllPharmacies(status?: string) {
    const where = status ? { status: status as any } : {};

    return this.prisma.pharmacy.findMany({
      where,
      include: {
        user: {
          select: { email: true },
        },
        _count: {
          select: { medications: true, orders: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ========================================
  // GET PHARMACY BY ID (with full documents)
  // ========================================

  async getPharmacyById(id: string) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { id },
      include: {
        user: {
          select: { email: true },
        },
        medications: {
          select: {
            id: true,
            name: true,
            quantity: true,
            price: true,
          },
        },
        orders: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            patient: {
              select: { firstName: true, lastName: true },
            },
          },
        },
        _count: {
          select: { medications: true, orders: true },
        },
      },
    });

    if (!pharmacy) {
      throw new NotFoundException('Pharmacy not found');
    }

    return pharmacy;
  }

  // ========================================
  // GET PHARMACY DOCUMENT (NEW)
  // ========================================

  async getPharmacyDocument(
    pharmacyId: string,
    documentType: 'rdb' | 'license',
  ) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { id: pharmacyId },
      select: {
        rdbCertificate: true,
        pharmacyLicense: true,
        name: true,
      },
    });

    if (!pharmacy) {
      throw new NotFoundException('Pharmacy not found');
    }

    const documentUrl =
      documentType === 'rdb'
        ? pharmacy.rdbCertificate
        : pharmacy.pharmacyLicense;

    if (!documentUrl) {
      throw new NotFoundException(
        `${documentType === 'rdb' ? 'RDB Certificate' : 'Pharmacy License'} not found`,
      );
    }

    return {
      pharmacyName: pharmacy.name,
      documentType:
        documentType === 'rdb' ? 'RDB Certificate' : 'Pharmacy License',
      documentUrl,
    };
  }

  // ========================================
  // APPROVE PHARMACY
  // ========================================

  async approvePharmacy(id: string, dto: ApprovePharmacyDto) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { id },
      include: {
        user: true,
      },
    });

    if (!pharmacy) {
      throw new NotFoundException('Pharmacy not found');
    }

    // Document verification gate (only when ENFORCE_VERIFICATION_DOCS=true; already-approved are grandfathered)
    await this.verificationReview.assertCanApprove('PHARMACY', id);

    // Update pharmacy status
    const updated = await this.prisma.pharmacy.update({
      where: { id },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
        rejectionReason: null, // Clear any previous rejection reason
      },
    });

    // Send approval email
    try {
      await this.emailService.sendPharmacyApproval(
        pharmacy.user.email,
        pharmacy.name,
        true,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send pharmacy approval email',
        String(error),
      );
    }

    // Create notification
    try {
      await this.notificationsService.create({
        pharmacyId: pharmacy.id,
        type: 'PHARMACY_APPROVED',
        title: 'Pharmacy Approved',
        message: `Congratulations! Your pharmacy "${pharmacy.name}" has been approved and is now live on E-Vuze.`,
      });
    } catch (error) {
      this.logger.error(
        'Failed to create approval notification',
        String(error),
      );
    }

    return updated;
  }

  // ========================================
  // REJECT PHARMACY
  // ========================================

  async rejectPharmacy(id: string, dto: RejectPharmacyDto) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { id },
      include: {
        user: true,
      },
    });

    if (!pharmacy) {
      throw new NotFoundException('Pharmacy not found');
    }

    // Update pharmacy status
    const updated = await this.prisma.pharmacy.update({
      where: { id },
      data: {
        status: 'REJECTED',
        rejectionReason: dto.reason,
        approvedAt: null,
      },
    });

    // Send rejection email
    try {
      await this.emailService.sendPharmacyApproval(
        pharmacy.user.email,
        pharmacy.name,
        false,
        dto.reason,
      );
    } catch (error) {
      this.logger.error(
        'Failed to send pharmacy rejection email',
        String(error),
      );
    }

    // Create notification
    try {
      await this.notificationsService.create({
        pharmacyId: pharmacy.id,
        type: 'PHARMACY_REJECTED',
        title: 'Pharmacy Application Update',
        message: `Your pharmacy application requires attention. Reason: ${dto.reason}. Please update your documents and resubmit.`,
      });
    } catch (error) {
      this.logger.error(
        'Failed to create rejection notification',
        String(error),
      );
    }

    return updated;
  }

  // ========================================
  // GET ALL PATIENTS - ADDED
  // ========================================

  async getAllPatients() {
    return this.prisma.patient.findMany({
      include: {
        user: {
          select: {
            email: true,
            isVerified: true,
            createdAt: true,
          },
        },
        _count: {
          select: { orders: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ========================================
  // GET RECENT ORDERS (Platform-wide)
  // ========================================

  async getRecentOrders(limit: number = 20) {
    return this.prisma.order.findMany({
      take: limit,
      include: {
        patient: {
          select: { firstName: true, lastName: true },
        },
        pharmacy: {
          select: { name: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ========================================
  // GET REVENUE ANALYTICS
  // ========================================

  async getRevenueAnalytics(startDate?: Date, endDate?: Date) {
    const where: any = {
      status: 'COMPLETED',
    };

    if (startDate && endDate) {
      where.createdAt = {
        gte: startDate,
        lte: endDate,
      };
    }

    const payments = await this.prisma.payment.findMany({
      where,
      select: {
        amount: true,
        createdAt: true,
        order: {
          select: {
            pharmacy: {
              select: { name: true },
            },
          },
        },
      },
    });

    // Group by date. Prisma returns Decimal for money columns: convert to a
    // number before adding, otherwise `+=` concatenates strings.
    const revenueByDate = sumRevenueByDate(payments);

    return {
      totalRevenue: payments.reduce((sum, p) => sum + Number(p.amount), 0),
      transactionCount: payments.length,
      revenueByDate,
    };
  }

  // ========================================
  // GET PHARMACIES WITH UNVERIFIED LOCATIONS
  // ========================================

  async getUnverifiedLocations() {
    return this.prisma.pharmacy.findMany({
      where: {
        isLocationVerified: false,
      },
      include: {
        user: { select: { email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ========================================
  // VERIFY PHARMACY LOCATION
  // ========================================

  async verifyPharmacyLocation(id: string, dto: VerifyLocationDto) {
    const pharmacy = await this.prisma.pharmacy.findUnique({ where: { id } });
    if (!pharmacy) throw new NotFoundException('Pharmacy not found');

    if (!dto.verified && !pharmacy.isLocationVerified)
      throw new ConflictException(
        'Pharmacy location is already flagged as unverified',
      );

    if (dto.verified && pharmacy.isLocationVerified)
      throw new ConflictException('Pharmacy location is already verified');

    return this.prisma.pharmacy.update({
      where: { id },
      data: {
        isLocationVerified: dto.verified,
        locationVerifiedAt: dto.verified ? new Date() : null,
      },
    });
  }

  // ========================================
  // GET BRANCHES WITH UNVERIFIED LOCATIONS
  // ========================================
  async getUnverifiedBranchLocations() {
    return this.prisma.branch.findMany({
      where: {
        isLocationVerified: false,
      },
      select: {
        id: true,
        name: true,
        address: true,
        latitude: true,
        longitude: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async verifyBranchLocation(id: string, dto: VerifyLocationDto) {
    const branch = await this.prisma.branch.findUnique({ where: { id } });
    if (!branch) throw new NotFoundException('Branch not found');

    if (!dto.verified && !branch.isLocationVerified)
      throw new ConflictException(
        'Branch location is already flagged as unverified',
      );

    if (dto.verified && branch.isLocationVerified)
      throw new ConflictException('Branch location is already verified');

    return this.prisma.branch.update({
      where: { id },
      data: {
        isLocationVerified: dto.verified,
        locationVerifiedAt: dto.verified ? new Date() : null,
      },
    });
  }
  async getPendingBranches() {
    const rows = await this.prisma.branch.findMany({
      where: { branchStatus: { in: ['INVITED', 'PENDING'] } },
      select: {
        id: true,
        name: true,
        address: true,
        phone: true,
        branchManagerEmail: true,
        pharmacyLicense: true,
        branchStatus: true,
        createdAt: true,
        pharmacy: {
          select: { id: true, name: true, representativeName: true },
        },
        manager: { select: { email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const completeness = await this.verificationReview.completenessFor('BRANCH', rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, documentCompleteness: completeness.get(r.id) }));
  }

  async approveBranch(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { pharmacy: { include: { user: true } }, manager: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');

    // Document verification gate (only when ENFORCE_VERIFICATION_DOCS=true; already-approved are grandfathered)
    await this.verificationReview.assertCanApprove('BRANCH', branchId);

    const updated = await this.prisma.branch.update({
      where: { id: branchId },
      data: { branchStatus: 'APPROVED', isActive: true },
    });

    if (branch.manager?.email) {
      await this.emailService.sendBranchApproval(
        branch.manager.email,
        branch.name,
        true,
      );
    }
    if (branch.pharmacy.user?.email) {
      await this.emailService.sendBranchApproval(
        branch.pharmacy.user.email,
        branch.name,
        true,
      );
    }

    return updated;
  }

  async rejectBranch(branchId: string, reason: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { pharmacy: { include: { user: true } }, manager: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');

    const updated = await this.prisma.branch.update({
      where: { id: branchId },
      data: { branchStatus: 'REJECTED', isActive: false },
    });

    if (branch.manager?.email) {
      await this.emailService.sendBranchApproval(
        branch.manager.email,
        branch.name,
        false,
        reason,
      );
    }
    if (branch.pharmacy.user?.email) {
      await this.emailService.sendBranchApproval(
        branch.pharmacy.user.email,
        branch.name,
        false,
        reason,
      );
    }

    return updated;
  }

  // ========================================
  // VERIFICATION: subject-level approve / reject (pharmacy, hospital, branch)
  // ========================================

  async approveVerificationSubject(
    user: { sub: string; role: string; email?: string },
    type: VerificationSubjectType,
    id: string,
    dto: { note?: string },
    meta: { ip?: string; userAgent?: string } = {},
  ) {
    const row = await this.verificationReview.findSubject(type, id);
    const operating = type === 'BRANCH' ? row.branchStatus : row.status;
    if (type === 'PHARMACY') {
      await this.approvePharmacy(id, { note: dto.note });
    } else if (type === 'BRANCH') {
      await this.approveBranch(id);
    } else {
      await this.verificationReview.assertCanApprove('HOSPITAL', id);
      await this.prisma.hospital.update({
        where: { id },
        data: { status: 'APPROVED' },
      });
      await this.verificationReview.notifyApplicant(
        'HOSPITAL',
        id,
        'Application approved',
        'Your application was approved.',
      );
    }
    await this.verificationReview.stamp(type, id, user.sub);
    await this.verificationReview.auditSubject(
      user,
      'VERIFICATION_SUBJECT_APPROVED',
      type,
      id,
      meta,
      {
        previousStatus: operating,
        note: cleanText(dto.note, 500),
      },
    );
    return {
      subjectType: type,
      subjectId: id,
      status: 'APPROVED',
      verificationStatus: (await this.verificationReview.findSubject(type, id))
        .verificationStatus,
    };
  }

  async rejectVerificationSubject(
    user: { sub: string; role: string; email?: string },
    type: VerificationSubjectType,
    id: string,
    reason: string,
    meta: { ip?: string; userAgent?: string } = {},
  ) {
    const clean = cleanText(reason, 500);
    if (!clean) throw new BadRequestException('a rejection reason is required');
    const row = await this.verificationReview.findSubject(type, id);
    const operating = type === 'BRANCH' ? row.branchStatus : row.status;
    if (type === 'PHARMACY') {
      await this.rejectPharmacy(id, { reason: clean });
    } else if (type === 'BRANCH') {
      await this.rejectBranch(id, clean);
    } else {
      await this.prisma.hospital.update({
        where: { id },
        data: { status: 'REJECTED' },
      });
      await this.verificationReview.notifyApplicant(
        'HOSPITAL',
        id,
        'Application update',
        'Your application needs attention. Open the verification page.',
      );
    }
    const delegate: any =
      type === 'PHARMACY'
        ? this.prisma.pharmacy
        : type === 'HOSPITAL'
          ? this.prisma.hospital
          : this.prisma.branch;
    await delegate.update({
      where: { id },
      data: { verificationStatus: 'REJECTED', verificationReason: clean },
    });
    await this.verificationReview.stamp(type, id, user.sub);
    await this.verificationReview.auditSubject(
      user,
      'VERIFICATION_SUBJECT_REJECTED',
      type,
      id,
      meta,
      {
        previousStatus: operating,
      },
    );
    return {
      subjectType: type,
      subjectId: id,
      status: 'REJECTED',
      verificationStatus: 'REJECTED',
    };
  }

  async updatePlatformSettings(dto: {
    supportEmail?: string;
    supportPhone?: string;
    supportName?: string;
  }) {
    return this.prisma.platformSettings.upsert({
      where: { id: 'singleton' },
      update: {
        ...(dto.supportEmail !== undefined && {
          supportEmail: dto.supportEmail,
        }),
        ...(dto.supportPhone !== undefined && {
          supportPhone: dto.supportPhone,
        }),
        ...(dto.supportName !== undefined && { supportName: dto.supportName }),
      },
      create: {
        id: 'singleton',
        supportEmail: dto.supportEmail,
        supportPhone: dto.supportPhone,
        supportName: dto.supportName,
      },
    });
  }
}

/**
 * Sum payment amounts per UTC day. Amounts may be Prisma Decimal, string or
 * number; they are always added as numbers (rounded to cents to avoid float drift).
 */
export function sumRevenueByDate(
  payments: Array<{ amount: unknown; createdAt: Date }>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const payment of payments) {
    const date = payment.createdAt.toISOString().split('T')[0];
    out[date] =
      Math.round(((out[date] ?? 0) + Number(payment.amount)) * 100) / 100;
  }
  return out;
}
