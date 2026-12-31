import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { VerificationService } from '../verification/verification.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../notifications/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ConfigService } from '@nestjs/config';
import * as QRCode from 'qrcode';
import { CreateBranchDto } from './dto';
import { BranchStatus, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';

@Injectable()
export class BranchesService {
  private readonly logger = new Logger(BranchesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    @Optional() private readonly verification?: VerificationService,
  ) {}

  async createBranch(hqUserId: string, dto: CreateBranchDto) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { userId: hqUserId },
      select: { id: true, name: true, status: true },
    });
    if (!pharmacy) throw new ForbiddenException('Pharmacy not found');
    if (pharmacy.status !== 'APPROVED')
      throw new ForbiddenException(
        'Pharmacy must be approved to create branches',
      );

    const owner = await this.prisma.user.findUnique({
      where: { id: hqUserId },
      select: { email: true },
    });
    if (
      owner &&
      owner.email.toLowerCase() === dto.branchManagerEmail.toLowerCase()
    )
      throw new ConflictException(
        'Branch manager email cannot be the same as the pharmacy owner email',
      );

    const existingEmail = await this.prisma.branch.findFirst({
      where: { branchManagerEmail: dto.branchManagerEmail },
    });
    if (existingEmail)
      throw new ConflictException('Email already assigned to another branch');

    const existingUser = await this.prisma.user.findUnique({
      where: { email: dto.branchManagerEmail },
    });
    if (existingUser)
      throw new ConflictException('Email already in use by an existing user');

    const branch = await this.prisma.branch.create({
      data: {
        pharmacyId: pharmacy.id,
        name: dto.name,
        address: dto.address,
        phone: dto.phone || '-',
        latitude: dto.latitude,
        longitude: dto.longitude,
        branchManagerEmail: dto.branchManagerEmail,
        branchStatus: BranchStatus.INVITED,
      },
      select: {
        id: true,
        name: true,
        address: true,
        branchManagerEmail: true,
        branchStatus: true,
        createdAt: true,
      },
    });

    try {
      await this.notificationsService.notifySuperAdminsNewBranch(
        branch.name,
        pharmacy.name,
      );
    } catch (error) {
      console.error('Failed to notify super admins about new branch:', error);
    }

    return branch;
  }

  async sendCredentials(branchId: string, hqUserId: string) {
    const branch = await this.validateBranchOwnership(branchId, hqUserId);
    if (branch.managerId)
      throw new BadRequestException('Credentials already sent');

    const tempPassword = this.generateSecurePassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 12);
    const tempPasswordHash = await bcrypt.hash(tempPassword, 12);
    const expiry = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

    const existingUser = await this.prisma.user.findUnique({
      where: { email: branch.branchManagerEmail },
    });
    if (existingUser)
      throw new ConflictException('User with this email already exists');

    const user = await this.prisma.user.create({
      data: {
        email: branch.branchManagerEmail,
        password: hashedPassword,
        role: UserRole.BRANCH_MANAGER,
        isVerified: true,
      },
    });

    await this.prisma.branch.update({
      where: { id: branchId },
      data: {
        managerId: user.id,
        tempPasswordHash,
        tempPasswordExpiry: expiry,
      },
    });

    await this.emailService.sendBranchCredentials(
      branch.branchManagerEmail,
      tempPassword,
      branch.pharmacy.name,
    );

    return { message: 'Credentials sent successfully' };
  }

  async resendCredentials(branchId: string, hqUserId: string) {
    const branch = await this.validateBranchOwnership(branchId, hqUserId);
    if (!branch.managerId)
      throw new BadRequestException('Send credentials first');
    if (branch.branchStatus === BranchStatus.APPROVED)
      throw new ForbiddenException('Cannot resend for approved branch');

    const tempPassword = this.generateSecurePassword();
    const hashedPassword = await bcrypt.hash(tempPassword, 12);
    const tempPasswordHash = await bcrypt.hash(tempPassword, 12);
    const expiry = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: branch.managerId },
        data: {
          password: hashedPassword,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      }),
      this.prisma.authSession.deleteMany({
        where: { userId: branch.managerId },
      }),
      this.prisma.branch.update({
        where: { id: branchId },
        data: {
          tempPasswordHash,
          tempPasswordExpiry: expiry,
          branchStatus: BranchStatus.INVITED,
        },
      }),
    ]);

    await this.emailService.sendBranchCredentials(
      branch.branchManagerEmail,
      tempPassword,
      branch.pharmacy.name,
    );

    return { message: 'Credentials resent successfully' };
  }

  async getMyBranches(hqUserId: string) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { userId: hqUserId },
      select: { id: true },
    });
    if (!pharmacy) throw new ForbiddenException('Pharmacy not found');

    return this.prisma.branch.findMany({
      where: { pharmacyId: pharmacy.id },
      select: {
        id: true,
        name: true,
        address: true,
        phone: true,
        latitude: true,
        longitude: true,
        branchManagerEmail: true,
        branchStatus: true,
        isActive: true,
        createdAt: true,
        manager: { select: { id: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getPharmacyBranches(managerUserId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { managerId: managerUserId },
      select: { id: true, pharmacyId: true },
    });

    if (!branch) {
      throw new ForbiddenException(
        'Only branch managers can access sibling branches',
      );
    }

    return this.prisma.branch.findMany({
      where: {
        pharmacyId: branch.pharmacyId,
        id: { not: branch.id },
        branchStatus: BranchStatus.APPROVED,
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        address: true,
        latitude: true,
        longitude: true,
      },
      orderBy: { name: 'asc' },
    });
  }

  async getMyBranchDetails(managerUserId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { managerId: managerUserId },
      select: {
        id: true,
        pharmacyId: true,
        name: true,
        address: true,
        latitude: true,
        longitude: true,
      },
    });

    if (!branch) {
      throw new NotFoundException('Branch not found');
    }

    return branch;
  }

  async getBranchDetails(branchId: string, hqUserId: string) {
    await this.validateBranchOwnership(branchId, hqUserId);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(
      now.getFullYear(),
      now.getMonth() + 1,
      0,
      23,
      59,
      59,
      999,
    );

    const [fullBranch, medicationCount, monthlyRevenue] = await Promise.all([
      this.prisma.branch.findUnique({
        where: { id: branchId },
        select: {
          id: true,
          name: true,
          address: true,
          phone: true,
          latitude: true,
          longitude: true,
          branchManagerEmail: true,
          branchStatus: true,
          isActive: true,
          createdAt: true,
          manager: { select: { id: true, email: true } },
          staff: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              status: true,
              user: { select: { email: true } },
            },
          },
        },
      }),
      this.prisma.medication.count({
        where: { branchId },
      }),
      this.prisma.order.aggregate({
        where: {
          branchId,
          createdAt: { gte: startOfMonth, lte: endOfMonth },
          status: 'COMPLETED',
        },
        _sum: { total: true },
      }),
    ]);

    return {
      ...fullBranch,
      medicationCount,
      monthlyRevenue: monthlyRevenue._sum.total ?? 0,
    };
  }

  async deleteBranch(branchId: string, hqUserId: string) {
    const branch = await this.validateBranchOwnership(branchId, hqUserId);
    if (branch.branchStatus === BranchStatus.APPROVED)
      throw new ForbiddenException('Cannot delete approved branch');

    await this.prisma.$transaction(async (tx) => {
      if (branch.managerId) {
        await tx.user.delete({ where: { id: branch.managerId } });
      }
      await tx.branch.delete({ where: { id: branchId } });
    });

    // Remove the branch's verification documents (rows and stored objects); never fails the delete.
    try {
      await this.verification?.deleteAllForSubject('BRANCH', branchId);
    } catch (e) {
      this.logger.warn(
        `Verification document cleanup failed for a deleted branch: ${(e as Error).name}`,
      );
    }

    return { message: 'Branch deleted successfully' };
  }

  private async validateBranchOwnership(branchId: string, hqUserId: string) {
    const pharmacy = await this.prisma.pharmacy.findUnique({
      where: { userId: hqUserId },
      select: { id: true },
    });
    if (!pharmacy) throw new ForbiddenException('Pharmacy not found');

    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      include: { pharmacy: { select: { id: true, name: true } } },
    });
    if (!branch) throw new NotFoundException('Branch not found');
    if (branch.pharmacyId !== pharmacy.id)
      throw new ForbiddenException('Access denied');

    return branch;
  }

  // ──────────────────────────────────────────
  // Branch QR — patient scans to quickly open the branch catalog
  // ──────────────────────────────────────────
  async generateBranchQr(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, name: true, address: true, phone: true },
    });
    if (!branch) throw new NotFoundException('Branch not found');

    const frontendUrl =
      this.configService.get('FRONTEND_URL') || 'http://localhost:3000';
    const deepLink = `${frontendUrl}/patient/branch/${branch.id}`;
    const qrDataUrl = await QRCode.toDataURL(deepLink);

    return {
      branchId: branch.id,
      name: branch.name,
      deepLink,
      qrCode: qrDataUrl,
    };
  }

  private generateSecurePassword(): string {
    const chars =
      'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%';
    const bytes = crypto.randomBytes(12);
    let password = '';
    for (let i = 0; i < 12; i++) {
      password += chars[bytes[i] % chars.length];
    }
    return password;
  }
}
