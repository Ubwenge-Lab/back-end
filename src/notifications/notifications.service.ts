import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PushService } from './push.service';
import type { PushCopyParams } from './push-copy';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsGateway } from './notifications.gateway';
import { EmailService } from './email.service';
import {
  DEFAULT_LIST_LIMIT,
  ListPage,
  ListPageParams,
  toListPage,
} from '../common/utils/pagination';
import { reportSilentFailure } from '../observability/silent-failure';

export interface CreateNotificationInput {
  userId?: string | null;
  pharmacyId?: string | null;
  patientId?: string | null;
  branchId?: string | null;
  orderId?: string | null;
  /** Deep-link target (ids only, never message text). */
  appointmentId?: string | null;
  /** Deep-link target for PRESCRIPTION_READY (id only, never message text). */
  prescriptionId?: string | null;
  type: any;
  title: string;
  message: string;
  /** Optional structured fields for clients (no secrets). Stored in notifications.data. */
  data?: Record<string, unknown> | null;
  /** Values for the localized push text (e.g. the reminder time). Not stored. */
  pushParams?: PushCopyParams;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private prisma: PrismaService,
    private gateway: NotificationsGateway,
    private emailService: EmailService,
    @Optional() private push?: PushService,
  ) {}

  /** Transient socket push that is never stored (e.g. a consent code). */
  pushTransient(userId: string, event: string, payload: unknown): boolean {
    try {
      return this.gateway.sendEventToUser(userId, event, payload);
    } catch {
      return false;
    }
  }

  /** Drop a user's live notification sockets (their session was revoked). */
  disconnectUser(userId: string) {
    this.gateway.disconnectUser(userId);
  }

  /**
   * Resolve who should receive a notification. `userId` wins; otherwise the
   * pharmacy side (owner, branch manager(s) and the branch's active
   * pharmacists) or the patient's user is looked up from the context ids.
   */
  private async resolveRecipients(data: CreateNotificationInput) {
    const ids = new Set<string>();
    if (data.userId) ids.add(data.userId);

    if (data.pharmacyId) {
      const pharmacy = await this.prisma.pharmacy.findUnique({
        where: { id: data.pharmacyId },
        select: { userId: true },
      });
      if (pharmacy?.userId) ids.add(pharmacy.userId);

      const branches = await this.prisma.branch.findMany({
        where: {
          pharmacyId: data.pharmacyId,
          ...(data.branchId ? { id: data.branchId } : {}),
        },
        select: { managerId: true },
      });
      for (const b of branches) if (b.managerId) ids.add(b.managerId);

      if (data.branchId) {
        const staff = await this.prisma.staff.findMany({
          where: {
            branchId: data.branchId,
            status: 'ACTIVE',
            user: { role: { in: ['PHARMACIST', 'BRANCH_MANAGER'] } },
          },
          select: { userId: true },
        });
        for (const s of staff) ids.add(s.userId);
      }
    }

    if (data.patientId) {
      const patient = await this.prisma.patient.findUnique({
        where: { id: data.patientId },
        select: { userId: true },
      });
      if (patient?.userId) ids.add(patient.userId);
    }

    return [...ids];
  }

  /**
   * Persist one notification per recipient and push it over the socket.
   * Never throws: a notification failure must not fail the calling request.
   * Returns the first created notification (or null).
   */
  async create(data: CreateNotificationInput) {
    try {
      const recipients = await this.resolveRecipients(data);
      let first: any = null;
      for (const userId of recipients) {
        const notification = await this.prisma.notification.create({
          data: {
            userId,
            patientId: data.patientId ?? null,
            pharmacyId: data.pharmacyId ?? null,
            orderId: data.orderId ?? null,
            appointmentId: data.appointmentId ?? null,
            prescriptionId: data.prescriptionId ?? null,
            type: data.type,
            title: data.title,
            message: data.message,
            ...(data.data ? { data: data.data as any } : {}),
          },
        });
        first ??= notification;
        try {
          this.gateway.sendNotificationToUser(userId, notification);
        } catch (err) {
          this.logger.warn(`Notification push failed: ${(err as Error).name}`);
        }
        // The one push hook: fire and forget. PushService never throws and is inert without Firebase.
        void this.push
          ?.notifyUser(userId, {
            type: String(data.type),
            notificationId: notification.id,
            appointmentId: data.appointmentId,
            orderId: data.orderId,
            prescriptionId: data.prescriptionId,
            params: data.pushParams,
          })
          .catch((e) => reportSilentFailure('push', 'dispatch', e));
      }
      return first;
    } catch (err) {
      this.logger.error(`Notification create failed: ${(err as Error).name}`);
      reportSilentFailure('notification', 'create', err);
      return null;
    }
  }

  async findByUser(
    userId: string,
    userType?: string,
    page: ListPageParams = { take: DEFAULT_LIST_LIMIT },
  ): Promise<ListPage<any>> {
    const hospitalRoles = ['doctor', 'hospital_admin', 'nurse', 'receptionist'];
    if (userType && hospitalRoles.includes(userType)) {
      if (userType === 'doctor') {
        const doctor = await this.prisma.doctor.findUnique({
          where: { userId },
        });
        if (!doctor) throw new ForbiddenException('Doctor record not found');
      } else if (userType === 'hospital_admin') {
        const hospital = await this.prisma.hospital.findUnique({
          where: { userId },
        });
        if (!hospital)
          throw new ForbiddenException('Hospital profile not found');
      } else {
        const staff = await this.prisma.hospitalStaff.findFirst({
          where: { userId },
        });
        if (!staff)
          throw new ForbiddenException('Hospital staff record not found');
      }
    }

    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.notification.count({ where: { userId } }),
    ]);
    return toListPage(rows, page.take, total);
  }

  /** Unread notifications of this user. Scoped by userId (notifications_userId_createdAt_idx). */
  async unreadCount(userId: string) {
    const unread = await this.prisma.notification.count({
      where: { userId, isRead: false },
    });
    return { unread };
  }

  async findAll(userId: string) {
    return this.prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async markAsRead(id: string, userId: string) {
    // Ownership predicate: a user may only mark their own notifications.
    const res = await this.prisma.notification.updateMany({
      where: { id, userId },
      data: { isRead: true },
    });
    if (res.count !== 1) throw new NotFoundException('Notification not found');
    return this.prisma.notification.findUnique({ where: { id } });
  }

  async remove(id: string, userId: string) {
    // Ownership predicate: a user may only delete their own notifications.
    const res = await this.prisma.notification.deleteMany({
      where: { id, userId },
    });
    if (res.count !== 1) throw new NotFoundException('Notification not found');
    return { deleted: true };
  }

  async markAllAsRead(userId: string, userType?: string) {
    return this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
  }

  async sendVerificationEmail(email: string, code: string) {
    await this.emailService.sendVerificationEmail(email, code);
  }

  async sendPasswordResetEmail(email: string, code: string) {
    await this.emailService.sendPasswordResetEmail(email, code);
  }

  async sendOrderNotification(data: {
    email: string;
    customerName: string;
    orderNumber: string;
    status: string;
    message: string;
  }) {
    await this.emailService.sendOrderNotification({
      email: data.email,
      name: data.customerName,
      orderNumber: data.orderNumber,
      status: data.status,
      message: data.message,
    });
  }

  async sendOrderStatusEmail(data: {
    email: string;
    name: string;
    orderNumber: string;
    status: string;
    message: string;
  }) {
    await this.emailService.sendOrderNotification(data);
  }

  async notifySuperAdminsNewPharmacy(pharmacyId: string, pharmacyName: string) {
    const superAdmins = await this.prisma.user.findMany({
      where: { role: 'SUPER_ADMIN' },
    });

    const title = 'New Pharmacy Application';
    const message = `${pharmacyName} has registered and is pending approval.`;

    for (const admin of superAdmins) {
      await this.create({
        userId: admin.id,
        type: 'PHARMACY_APPROVED',
        title,
        message,
      });
    }

    await this.emailService.sendSuperAdminAlert(
      title,
      message,
      'Review Pharmacy',
      `${process.env.FRONTEND_URL || 'http://localhost:3000'}/super-admin/pharmacies`,
    );
  }

  async notifySuperAdminsNewBranch(branchName: string, pharmacyName: string) {
    const superAdmins = await this.prisma.user.findMany({
      where: { role: 'SUPER_ADMIN' },
    });

    const title = 'New Branch Registration';
    const message = `A new branch "${branchName}" has been registered by "${pharmacyName}" and its coordinates are pending verification.`;

    for (const admin of superAdmins) {
      await this.create({
        userId: admin.id,
        type: 'PHARMACY_APPROVED',
        title,
        message,
      });
    }

    await this.emailService.sendSuperAdminAlert(
      title,
      message,
      'Verify Location',
      `${process.env.FRONTEND_URL || 'http://localhost:3000'}/super-admin/branches`,
    );
  }

  async sendStaffCredentials(
    email: string,
    tempPassword: string,
    pharmacyName: string,
    branchName: string,
    role: string,
  ) {
    await this.emailService.sendStaffCredentials(
      email,
      tempPassword,
      pharmacyName,
      branchName,
      role,
    );
  }

  async sendHospitalStaffCredentials(
    email: string,
    tempPassword: string,
    hospitalName: string,
    role: string,
  ): Promise<boolean> {
    return this.emailService.sendHospitalStaffCredentials(
      email,
      tempPassword,
      hospitalName,
      role,
    );
  }

  async sendAppointmentConfirmation(data: {
    email: string;
    recipientName: string;
    doctorName: string;
    patientName: string;
    hospitalName: string;
    date: Date;
    reason: string;
    appointmentId: string;
    role: 'PATIENT' | 'DOCTOR';
    appointmentType: 'ONLINE' | 'IN_PERSON';
    hospitalAddress?: string;
  }) {
    await this.emailService.sendAppointmentConfirmation(data);
  }

  async notifySuperAdminsNewHospital(hospitalId: string, hospitalName: string) {
    const superAdmins = await this.prisma.user.findMany({
      where: { role: 'SUPER_ADMIN' },
    });

    const title = 'New Hospital Application';
    const message = `${hospitalName} has registered and is pending approval.`;

    for (const admin of superAdmins) {
      await this.create({
        userId: admin.id,
        type: 'PHARMACY_APPROVED',
        title,
        message,
      });
    }

    await this.emailService.sendSuperAdminAlert(
      title,
      message,
      'Review Hospital',
      `${process.env.FRONTEND_URL || 'http://localhost:3000'}/super-admin/hospitals`,
    );
  }

  async sendStockAlertNotification(
    userIds: string[],
    email: string,
    itemName: string,
    itemType: string,
    currentQuantity: number,
    threshold: number,
    facilityName: string,
  ) {
    const title = 'Critical Stock Alert';
    const message = `Inventory for ${itemName} (${itemType}) has dropped to ${currentQuantity} (Threshold: ${threshold}).`;

    for (const userId of userIds) {
      await this.create({
        userId,
        type: 'LOW_STOCK',
        title,
        message,
      });
    }

    await this.emailService.sendStockAlertEmail(
      email,
      itemName,
      itemType,
      currentQuantity,
      threshold,
      facilityName,
    );
  }

  async sendExpiryAlertNotification(
    userIds: string[],
    email: string,
    itemName: string,
    itemType: string,
    batchNumber: string | null,
    daysLeft: number,
    expiryDate: string,
    facilityName: string,
  ) {
    const title = 'Upcoming Expiry Warning';
    const message = `${itemName} (${itemType}) is expiring in ${daysLeft} days.`;

    for (const userId of userIds) {
      await this.create({
        userId,
        type: 'EXPIRY_WARNING',
        title,
        message,
      });
    }

    await this.emailService.sendExpiryAlertEmail(
      email,
      itemName,
      itemType,
      batchNumber,
      daysLeft,
      expiryDate,
      facilityName,
    );
  }
}
