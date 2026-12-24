// backend/src/orders/orders.service.ts

import {
  findPharmacyStaffScope,
  isPrescriptionIssuerOrHospitalStaff,
} from '../common/utils/caller-hospital.util';
import { OrderStatus } from '@prisma/client';
import { decryptDeterministic } from '../common/utils/encryption.util';
import { splitInsuredAmount } from '../common/utils/insurance-coverage.util';
import {
  IDEMPOTENCY_WINDOW_MS,
  isIdempotencyKeyConflict,
  normalizeForFingerprint,
  sha256Hex,
} from '../common/idempotency/idempotency.util';
import {
  Injectable,
  UnprocessableEntityException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PatientsService } from '../patients/patients.service';
import { PharmaciesService } from '../pharmacies/pharmacies.service';
import { MedicationsService } from '../medications/medications.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StaffService } from '../staff/staff.service';
import { CreateOrderDto, UpdateOrderStatusDto, CancelOrderDto } from './dto';
import { FLAT_DELIVERY_FEE_RWF } from './orders.constants';
import { obsMetrics } from '../observability/metrics';
import {
  PRESCRIPTION_EXPIRED_MESSAGE,
  isPrescriptionExpired,
} from '../prescriptions/prescription-validity';

export { IDEMPOTENCY_WINDOW_MS };

/** Stable fingerprint of the order request (key order and item order do not matter). */
export function fingerprintOrderRequest(dto: CreateOrderDto): string {
  const body: any = normalizeForFingerprint(dto);
  if (Array.isArray(body.items)) {
    body.items = [...body.items].sort((a: any, b: any) =>
      String(a.medicationId).localeCompare(String(b.medicationId)),
    );
  }
  return sha256Hex(JSON.stringify(body));
}

function isKeyConflict(e: any): boolean {
  return isIdempotencyKeyConflict(e, 'order_idempotency_keys');
}

import {
  DEFAULT_LIST_LIMIT,
  ListPage,
  ListPageParams,
  toListPage,
} from '../common/utils/pagination';
import { PUBLIC_PHARMACY_SELECT } from '../common/constants/public-selects';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private prisma: PrismaService,
    private patientsService: PatientsService,
    private pharmaciesService: PharmaciesService,
    private medicationsService: MedicationsService,
    private notificationsService: NotificationsService,
    private staffService: StaffService,
  ) {}

  // ========================================
  // CREATE ORDER (Patient places order)
  // ========================================

  getQuote(type?: string) {
    const isDelivery = type === 'DELIVERY';
    return {
      type: isDelivery ? 'DELIVERY' : 'PICKUP',
      deliveryFee: isDelivery ? FLAT_DELIVERY_FEE_RWF : 0,
      flatDeliveryFee: FLAT_DELIVERY_FEE_RWF,
      currency: 'RWF',
    };
  }

  /**
   * Placing an order in a patient's name is only for staff of the pharmacy/branch the
   * order is placed at (POS), or, for a prescription order, the issuing doctor or
   * staff of the issuing hospital.
   */
  private async assertMayOrderOnBehalf(
    userId: string,
    dto: { pharmacyId: string; branchId: string; prescriptionId?: string },
  ) {
    const scope = await findPharmacyStaffScope(this.prisma as any, userId);
    if (
      scope &&
      scope.pharmacyId === dto.pharmacyId &&
      (!scope.branchId || scope.branchId === dto.branchId)
    ) {
      return;
    }
    if (dto.prescriptionId) {
      const prescription = await this.prisma.prescription.findUnique({
        where: { id: dto.prescriptionId },
        select: { doctorId: true, hospitalId: true },
      });
      if (
        prescription &&
        (await isPrescriptionIssuerOrHospitalStaff(
          this.prisma as any,
          prescription,
          userId,
        ))
      ) {
        return;
      }
    }
    throw new ForbiddenException(
      'You are not allowed to place an order for this patient',
    );
  }

  private readonly orderInclude = {
    orderItems: { include: { medication: true } },
    pharmacy: { select: PUBLIC_PHARMACY_SELECT },
    prescription: true,
  } as const;

  /** Returns the original order for a live key, 422 if the body differs, null if no live claim. */
  private async replayIfClaimed(
    userId: string,
    key: string,
    requestHash: string,
  ) {
    const claim = await this.prisma.orderIdempotencyKey.findUnique({
      where: { userId_key: { userId, key } },
    });
    if (
      !claim ||
      Date.now() - claim.createdAt.getTime() > IDEMPOTENCY_WINDOW_MS
    ) {
      return null;
    }
    if (claim.requestHash !== requestHash) {
      throw new UnprocessableEntityException(
        'Idempotency-Key was already used with a different request body',
      );
    }
    if (!claim.orderId) return null;
    return this.prisma.order.findUnique({
      where: { id: claim.orderId },
      include: this.orderInclude,
    });
  }

  /**
   * One order per prescription (also enforced by the unique index on
   * orders.prescriptionId). A prescription sent to a branch (patient request or
   * counter upload, `branchId` set) can only be ordered from that branch, and its
   * prescription-only items must be typed lines of the prescription, within the
   * prescribed quantity. Prescriptions without a branch keep the older rules.
   */
  private async assertPrescriptionUsable(
    prescription: {
      id: string;
      branchId: string | null;
      doctorId?: string | null;
      createdAt?: Date;
      prescriptionMedications: {
        matchedMedicationId: string | null;
        quantity: number;
        isHospitalMed?: boolean;
        dispenseStatus?: string;
      }[];
    },
    dto: CreateOrderDto,
  ) {
    const used = await this.prisma.order.findFirst({
      where: { prescriptionId: prescription.id },
      select: { id: true },
    });
    if (used) {
      throw new ConflictException(
        'This prescription has already been used for an order',
      );
    }
    // Doctor-issued prescriptions are valid for PRESCRIPTION_VALIDITY_DAYS (7)
    // from issue; checked after the "already used" 409 so a fulfilled
    // prescription keeps answering 409. Scan requests do not expire.
    if (
      prescription.doctorId &&
      prescription.createdAt &&
      isPrescriptionExpired(prescription.createdAt)
    ) {
      throw new BadRequestException(PRESCRIPTION_EXPIRED_MESSAGE);
    }
    // Doctor-issued prescriptions have no branch (the patient picks one, see
    // `suggestedPharmacy`) but their prescription-only items are still held to
    // the typed lines; web-checkout uploads (no branch, no doctor) keep the
    // older looser rules.
    if (!prescription.branchId && !prescription.doctorId) return;

    if (prescription.branchId) {
      if (dto.branchId !== prescription.branchId) {
        throw new BadRequestException(
          'This prescription was sent to a different branch; order from that branch',
        );
      }
      const branch = await this.prisma.branch.findUnique({
        where: { id: dto.branchId },
        select: { pharmacyId: true },
      });
      if (!branch || branch.pharmacyId !== dto.pharmacyId) {
        throw new BadRequestException(
          'Branch does not belong to this pharmacy',
        );
      }
    }

    const rxItems = await this.prisma.medication.findMany({
      where: {
        id: { in: dto.items.map((i) => i.medicationId) },
        requiresPrescription: true,
      },
      select: { id: true, name: true },
    });
    for (const med of rxItems) {
      // A line the hospital dispensed itself is never orderable from a pharmacy.
      const prescribed = prescription.prescriptionMedications
        .filter(
          (l) =>
            l.matchedMedicationId === med.id &&
            !l.isHospitalMed &&
            (l.dispenseStatus ?? 'PENDING') === 'PENDING',
        )
        .reduce((sum, l) => sum + l.quantity, 0);
      const ordered = dto.items
        .filter((i) => i.medicationId === med.id)
        .reduce((sum, i) => sum + i.quantity, 0);
      if (prescribed === 0) {
        throw new BadRequestException(
          `${med.name} is not on this prescription`,
        );
      }
      if (ordered > prescribed) {
        throw new BadRequestException(
          `${med.name}: prescribed quantity is ${prescribed}`,
        );
      }
    }
  }

  async create(userId: string, dto: CreateOrderDto, idempotencyKey?: string) {
    const requestHash = idempotencyKey ? fingerprintOrderRequest(dto) : '';
    if (idempotencyKey) {
      const original = await this.replayIfClaimed(
        userId,
        idempotencyKey,
        requestHash,
      );
      if (original) return original;
    }

    // Resolve patient: self-ordering patient or POS staff providing patientId
    let patient: Awaited<ReturnType<typeof this.patientsService.findByUserId>>;
    try {
      patient = await this.patientsService.findByUserId(userId);
    } catch {
      if (!dto.patientId) {
        throw new BadRequestException(
          'patientId is required when creating an order on behalf of a patient',
        );
      }
      const found = await this.prisma.patient.findUnique({
        where: { id: dto.patientId },
      });
      if (!found) throw new NotFoundException('Patient not found');
      patient = found as any;
      await this.assertMayOrderOnBehalf(userId, dto);
    }

    // Validate prescription before touching inventory
    if (dto.prescriptionId) {
      const prescription = await this.prisma.prescription.findUnique({
        where: { id: dto.prescriptionId },
        include: {
          prescriptionMedications: {
            select: {
              matchedMedicationId: true,
              quantity: true,
              isHospitalMed: true,
              dispenseStatus: true,
            },
          },
        },
      });
      if (!prescription) throw new NotFoundException('Prescription not found');
      if (prescription.patientId !== patient.id)
        throw new ForbiddenException(
          'Prescription does not belong to this patient',
        );
      if (prescription.status !== 'APPROVED')
        throw new BadRequestException(
          'Prescription must be approved by a pharmacist before placing an order',
        );
      await this.assertPrescriptionUsable(prescription, dto);
    }

    const pharmacy = await this.pharmaciesService.findById(dto.pharmacyId);

    // Validate pharmacy is approved
    if (pharmacy.status !== 'APPROVED') {
      throw new BadRequestException('Pharmacy is not approved');
    }

    // Tenancy: the branch must exist and belong to the named pharmacy, so a
    // caller cannot route an order (and its notifications) to another
    // pharmacy's branch.
    const orderBranch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      select: { pharmacyId: true },
    });
    if (!orderBranch) throw new NotFoundException('Branch not found');
    if (orderBranch.pharmacyId !== dto.pharmacyId) {
      throw new BadRequestException('Branch does not belong to this pharmacy');
    }

    // Validate items and calculate subtotal
    let order: Awaited<ReturnType<typeof this.createInTx>>;
    try {
      order = await this.createInTx(
        userId,
        dto,
        patient,
        idempotencyKey,
        requestHash,
      );
    } catch (e: any) {
      // A concurrent request with the same key committed first: the unique
      // (userId, key) constraint is the arbiter. Return its order.
      if (idempotencyKey && e?.code === 'P2002' && isKeyConflict(e)) {
        const original = await this.replayIfClaimed(
          userId,
          idempotencyKey,
          requestHash,
        );
        if (original) return original;
      }
      // Two requests used the same prescription at once: the unique index decides.
      if (
        e?.code === 'P2002' &&
        String(e?.meta?.target ?? '').includes('prescriptionId')
      ) {
        throw new ConflictException(
          'This prescription has already been used for an order',
        );
      }
      throw e;
    }

    // FIX: Send notifications AFTER transaction commits to avoid foreign key issues
    // This ensures the order exists in the database before creating notifications
    try {
      // Send notification to pharmacy
      await this.notificationsService.create({
        pharmacyId: pharmacy.id,
        branchId: order.branchId,
        orderId: order.id,
        type: 'ORDER_PLACED',
        title: 'New Order Received',
        message: `New order #${order.orderNumber} from ${patient.firstName} ${patient.lastName}`,
      });

      // Send notification to patient
      await this.notificationsService.create({
        patientId: patient.id,
        orderId: order.id,
        type: 'ORDER_PLACED',
        title: 'Order Placed Successfully',
        message: `Your order #${order.orderNumber} has been placed and is awaiting pharmacy confirmation.`,
      });
    } catch (notificationError) {
      // Log error but don't fail the order creation
      console.error('Failed to send notifications:', notificationError);
    }

    obsMetrics.orderCreated();
    return order;
  }

  private createInTx(
    userId: string,
    dto: CreateOrderDto,
    patient: {
      id: string;
      insuranceProvider?: string | null;
      insuranceCoverage?: number | null;
    },
    idempotencyKey: string | undefined,
    requestHash: string,
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        if (idempotencyKey) {
          // Claim the key first: a concurrent twin blocks here on the unique
          // index until we commit (then gets P2002) or roll back (then proceeds).
          await tx.orderIdempotencyKey.deleteMany({
            where: {
              userId,
              key: idempotencyKey,
              createdAt: { lt: new Date(Date.now() - IDEMPOTENCY_WINDOW_MS) },
            },
          });
          await tx.orderIdempotencyKey.create({
            data: { userId, key: idempotencyKey, requestHash },
          });
        }
        let subtotal = 0;
        const orderItems: {
          medicationId: string;
          quantity: number;
          price: number;
        }[] = [];

        for (const item of dto.items) {
          // Fetching medication within the transaction to ensure stock is up-to-date
          const medication = await tx.medication.findUnique({
            where: { id: item.medicationId },
          });

          if (!medication) {
            throw new NotFoundException(
              `Medication ${item.medicationId} not found`,
            );
          }

          // Check stock
          if (medication.quantity < item.quantity) {
            throw new BadRequestException(
              `Insufficient stock for ${medication.name}. Available: ${medication.quantity}`,
            );
          }

          // Check pharmacy match
          if (medication.pharmacyId !== dto.pharmacyId) {
            throw new BadRequestException(
              `Medication ${medication.name} does not belong to this pharmacy`,
            );
          }

          // Check prescription requirement
          if (medication.requiresPrescription && !dto.prescriptionId) {
            throw new BadRequestException(
              `Prescription required for ${medication.name}`,
            );
          }

          subtotal += medication.price * item.quantity;
          orderItems.push({
            medicationId: medication.id,
            quantity: item.quantity,
            price: medication.price,
          });
          // FIX: Use atomic update with condition to prevent race conditions
          // This prevents overselling by ensuring quantity doesn't go negative
          const updateResult = await tx.medication.updateMany({
            where: {
              id: item.medicationId,
              quantity: { gte: item.quantity }, // Only update if sufficient stock
            },
            data: {
              quantity: { decrement: item.quantity },
            },
          });

          // If no rows were updated, stock was insufficient (race condition occurred)
          if (updateResult.count === 0) {
            throw new BadRequestException(
              `Insufficient stock for ${medication.name}. Stock may have been depleted by another order.`,
            );
          }
        }

        // Calculate delivery fee if applicable
        let deliveryFee = 0;
        let deliveryZone: string | null = null;

        if (dto.type === 'DELIVERY') {
          if (!dto.deliveryAddress) {
            throw new BadRequestException(
              'Delivery address is required for delivery orders',
            );
          }

          // For MVP, use fixed delivery zones
          // In production, calculate based on actual coordinates
          deliveryFee = FLAT_DELIVERY_FEE_RWF; // Fixed delivery fee for MVP
          deliveryZone = 'Zone 1';
        }

        // Calculate total
        const total = subtotal + deliveryFee;

        // Handle insurance if applicable
        let insuranceCoverage = 0;
        let patientPayment = total;

        if (dto.paymentMethod === 'INSURANCE') {
          if (!patient.insuranceProvider || !patient.insuranceCoverage) {
            throw new BadRequestException(
              'Patient does not have valid insurance',
            );
          }

          // Coverage is clamped to [0, 100]; payable can never go negative.
          const split = splitInsuredAmount(subtotal, patient.insuranceCoverage);
          insuranceCoverage = split.covered;
          patientPayment = split.patientShare + deliveryFee;
        }

        // Generate unique order number
        const orderNumber = this.generateOrderNumber();

        // Create order
        const createdOrder = await tx.order.create({
          data: {
            patientId: patient.id,
            pharmacyId: dto.pharmacyId,
            branchId: dto.branchId,
            orderNumber,
            type: dto.type,
            status: 'PENDING',
            deliveryAddress: dto.deliveryAddress,
            deliveryFee,
            deliveryZone,
            prescriptionId: dto.prescriptionId,
            subtotal,
            total,
            paymentMethod: dto.paymentMethod,
            paymentStatus: 'PENDING',
            insuranceCoverage,
            patientPayment,
            orderItems: {
              create: orderItems,
            },
          },
          include: {
            orderItems: {
              include: {
                medication: true,
              },
            },
            pharmacy: { select: PUBLIC_PHARMACY_SELECT },
            prescription: true,
          },
        });
        if (idempotencyKey) {
          await tx.orderIdempotencyKey.update({
            where: { userId_key: { userId, key: idempotencyKey } },
            data: { orderId: createdOrder.id },
          });
        }
        return createdOrder;
      },
      {
        timeout: 20000, // Increased for remote Supabase latency
      },
    );
  }

  // ========================================
  // GET ORDER BY ID
  // ========================================

  async findById(id: string, userId?: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        patient: {
          include: {
            user: {
              select: { email: true },
            },
          },
        },
        pharmacy: { select: PUBLIC_PHARMACY_SELECT },
        prescription: true,
        orderItems: {
          include: {
            medication: true,
          },
        },
        payment: true,
      },
    });

    // FIX: Added null check for order
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    // Verify identity
    if (userId) {
      const patient = await this.patientsService
        .findByUserId(userId)
        .catch(() => null);
      const pharmacy = await this.pharmaciesService
        .findByUserId(userId)
        .catch(() => null);
      const staff = await this.staffService
        .findByUserId(userId)
        .catch(() => null);
      const branchManager = await this.prisma.branch.findFirst({
        where: { managerId: userId },
      });

      const isOwner =
        (patient && order.patientId === patient.id) ||
        (pharmacy && order.pharmacyId === pharmacy.id) ||
        (staff && staff.branch.id === order.branchId) ||
        (branchManager && branchManager.id === order.branchId);

      if (!isOwner) {
        throw new ForbiddenException(
          'You are not authorized to access this order',
        );
      }
    }

    return order;
  }

  // ========================================
  // GET PATIENT ORDERS
  // ========================================

  async findByPatient(
    userId: string,
    status?: string,
    page: ListPageParams = { take: DEFAULT_LIST_LIMIT },
  ): Promise<ListPage<any>> {
    const patient = await this.patientsService.findByUserId(userId);

    const where: any = { patientId: patient.id };
    if (status) {
      where.status = status;
    }

    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          pharmacy: {
            select: { name: true, phone: true, address: true },
          },
          orderItems: {
            include: {
              medication: {
                select: { name: true, imageUrl: true },
              },
            },
          },
        },
        // id is a tiebreaker so cursor paging is stable for equal createdAt
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.order.count({ where }),
    ]);

    return toListPage(rows, page.take, total);
  }

  // ========================================
  // GET PHARMACY ORDERS
  // ========================================

  async findByPharmacy(
    userId: string,
    status?: string,
    page: ListPageParams = { take: DEFAULT_LIST_LIMIT },
  ): Promise<ListPage<any>> {
    let pharmacyId: string;
    let branchId: string | undefined;

    try {
      const pharmacy = await this.pharmaciesService.findByUserId(userId);
      pharmacyId = pharmacy.id;
    } catch (e) {
      // Check if Branch Manager
      const branchManager = await this.prisma.branch.findFirst({
        where: { managerId: userId },
      });
      if (branchManager) {
        pharmacyId = branchManager.pharmacyId;
        branchId = branchManager.id;
      } else {
        // Try finding as Staff
        const staff = await this.staffService.findByUserId(userId);
        pharmacyId = staff.branch.pharmacyId;
        branchId = staff.branch.id;
      }
    }

    const where: any = { pharmacyId };
    if (branchId) {
      where.branchId = branchId;
    }
    if (status) {
      where.status = status;
    }

    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          patient: {
            select: { firstName: true, lastName: true, phone: true },
          },
          orderItems: {
            include: {
              medication: {
                select: { name: true },
              },
            },
          },
          prescription: {
            select: { id: true, fileUrl: true, status: true },
          },
        },
        // id is a tiebreaker so cursor paging is stable for equal createdAt
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.order.count({ where }),
    ]);
    const paged = toListPage(rows, page.take, total);

    // The Prisma encryption extension does not decrypt nested selects, so the
    // patient phone arrives as ciphertext. Orders are already scoped above to
    // the caller's pharmacy / branch, so decrypting here only reveals the phone
    // to staff of the order's own branch. Never logged.
    return {
      ...paged,
      items: paged.items.map((o) =>
        o.patient?.phone
          ? {
              ...o,
              patient: {
                ...o.patient,
                phone: decryptDeterministic(o.patient.phone),
              },
            }
          : o,
      ),
    };
  }

  // ========================================
  // PATIENT ORDER SUMMARY (counts by status)
  // ========================================

  /**
   * Counts of the signed-in patient's orders by status. One indexed GROUP BY on
   * orders.patientId; no order rows, no PII. Every status is present (0 when none).
   */
  async summaryForPatient(userId: string) {
    const patient = await this.patientsService.findByUserId(userId);
    const groups = await this.prisma.order.groupBy({
      by: ['status'],
      where: { patientId: patient.id },
      _count: { _all: true },
    });
    const byStatus: Record<string, number> = {};
    for (const st of Object.values(OrderStatus)) byStatus[st] = 0;
    let total = 0;
    for (const g of groups) {
      byStatus[g.status] = g._count._all;
      total += g._count._all;
    }
    return { total, byStatus };
  }

  // ========================================
  // UPDATE ORDER STATUS (Pharmacy)
  // ========================================

  async updateStatus(id: string, userId: string, dto: UpdateOrderStatusDto) {
    const order = await this.findById(id);

    let isAuthorized = false;

    // Check if Pharmacy Owner
    try {
      const pharmacy = await this.pharmaciesService.findByUserId(userId);
      if (order.pharmacyId === pharmacy.id) isAuthorized = true;
    } catch (e) {
      // Check if Branch Manager
      const branchManager = await this.prisma.branch.findFirst({
        where: { managerId: userId },
      });
      if (branchManager && branchManager.id === order.branchId) {
        isAuthorized = true;
      } else {
        // Check if Staff
        try {
          const staff = await this.staffService.findByUserId(userId);
          if (staff.branch.id === order.branchId) isAuthorized = true;
        } catch (err) {
          // Not staff either
        }
      }
    }

    if (!isAuthorized) {
      throw new ForbiddenException('You can only update your own orders');
    }

    // Validate status transition
    this.validateStatusTransition(order.status as any, dto.status as any);

    // Update order: the status change is a conditional transition (only from
    // the status we validated) and, for CANCELLED, stock is restored in the
    // same transaction — so a repeat/concurrent request is rejected and stock
    // is restored exactly once.
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.order.updateMany({
        where: { id, status: order.status as any },
        data: {
          status: dto.status as any,
          cancellationReason: dto.cancellationReason,
          cancelledAt: dto.status === 'CANCELLED' ? new Date() : undefined,
          ...(dto.status === 'CANCELLED'
            ? this.releasePrescriptionData(order)
            : {}),
        },
      });
      if (res.count !== 1) {
        throw new BadRequestException(
          'Order status changed concurrently; reload and retry',
        );
      }
      if (dto.status === 'CANCELLED') {
        await this.restoreOrderStock(tx, order.orderItems);
      }
    });

    const updated = await this.prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        patient: true,
        pharmacy: { select: PUBLIC_PHARMACY_SELECT },
        orderItems: {
          include: {
            medication: true,
          },
        },
      },
    });

    // Send notifications based on status
    await this.sendStatusNotification(updated);

    return updated;
  }

  // ========================================
  // CANCEL ORDER (Patient)
  // ========================================

  async cancel(id: string, userId: string, dto: CancelOrderDto) {
    const order = await this.findById(id);
    const patient = await this.patientsService.findByUserId(userId);

    // Verify patient owns this order
    if (order.patientId !== patient.id) {
      throw new ForbiddenException('You can only cancel your own orders');
    }

    // Check if cancellation is allowed (only until PREPARING). Anything not
    // in this list (incl. CANCELLED itself) is rejected.
    const cancellable = ['PENDING', 'ACCEPTED'];
    if (!cancellable.includes(order.status)) {
      throw new BadRequestException(
        order.status === 'CANCELLED'
          ? 'Order is already cancelled'
          : 'Cannot cancel order at this stage. Please contact the pharmacy.',
      );
    }

    // Cancel atomically: conditional transition + stock restore in one
    // transaction. Exactly one caller wins; replays get count 0 and are
    // rejected without touching stock.
    const cancelled = await this.prisma.$transaction(async (tx) => {
      const res = await tx.order.updateMany({
        where: {
          id,
          patientId: patient.id,
          status: { in: cancellable as any },
        },
        data: {
          status: 'CANCELLED',
          cancellationReason: dto.cancellationReason,
          cancelledAt: new Date(),
          ...this.releasePrescriptionData(order),
        },
      });
      if (res.count !== 1) {
        throw new BadRequestException(
          'Order can no longer be cancelled (already cancelled or in progress)',
        );
      }
      // Restore stock since it was reserved during order creation
      await this.restoreOrderStock(tx, order.orderItems);
      return tx.order.findUniqueOrThrow({ where: { id } });
    });

    // Notify pharmacy
    await this.notificationsService.create({
      pharmacyId: order.pharmacyId,
      branchId: order.branchId,
      orderId: order.id,
      type: 'ORDER_CANCELLED',
      title: 'Order Cancelled',
      message: `Order #${order.orderNumber} has been cancelled by the patient.`,
    });

    return cancelled;
  }

  // ========================================
  // HELPER FUNCTIONS
  // ========================================

  // Use timestamp + random suffix to avoid race conditions when multiple
  // orders are created simultaneously (count-based numbering causes duplicates
  // under concurrent load because two transactions can read the same count
  // before either has committed its new row).
  private generateOrderNumber(): string {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    // 4 random hex chars give 65 536 combinations — collision-proof for any
    // realistic daily volume while keeping the number human-readable.
    const suffix = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .toUpperCase()
      .padStart(4, '0');
    return `ORD-${year}${month}${day}-${suffix}`;
  }

  private async restoreOrderStock(
    tx: any,
    items: { medicationId: string; quantity: number }[],
  ) {
    for (const item of items) {
      await tx.medication.update({
        where: { id: item.medicationId },
        data: { quantity: { increment: item.quantity } },
      });
    }
  }

  /**
   * orders.prescriptionId is unique, so a cancelled order would burn its
   * prescription. When an order is cancelled before anything was handed out
   * (PENDING, ACCEPTED, PREPARING; stock is restored) the live link is nulled
   * in the cancel transaction and kept in `releasedPrescriptionId` for audit,
   * so the patient can order again. Later cancellations (ready, out for
   * delivery) keep the link: the medicine may already have left the pharmacy.
   */
  private releasePrescriptionData(order: {
    status: string;
    prescriptionId?: string | null;
  }) {
    if (
      !order.prescriptionId ||
      !['PENDING', 'ACCEPTED', 'PREPARING'].includes(order.status)
    ) {
      return {};
    }
    return {
      prescriptionId: null,
      releasedPrescriptionId: order.prescriptionId,
    };
  }

  private validateStatusTransition(currentStatus: string, newStatus: string) {
    const validTransitions: Record<string, string[]> = {
      PENDING: ['ACCEPTED', 'PREPARING', 'CANCELLED'],
      ACCEPTED: ['PREPARING', 'CANCELLED'],
      PREPARING: ['READY', 'READY_FOR_PICKUP', 'OUT_FOR_DELIVERY', 'CANCELLED'],
      READY: ['OUT_FOR_DELIVERY'],
      OUT_FOR_DELIVERY: ['DELIVERED', 'CANCELLED'],
      READY_FOR_PICKUP: ['COMPLETED', 'CANCELLED'],
      DELIVERED: ['COMPLETED'],
    };

    if (!validTransitions[currentStatus]?.includes(newStatus)) {
      throw new BadRequestException(
        `Cannot transition from ${currentStatus} to ${newStatus}`,
      );
    }
  }

  private async sendStatusNotification(order: any) {
    const notificationMap: Record<
      string,
      { title: string; message: string; type: any }
    > = {
      ACCEPTED: {
        title: 'Order Accepted',
        message: `Your order #${order.orderNumber} has been accepted by ${order.pharmacy.name}`,
        type: 'ORDER_ACCEPTED',
      },
      PREPARING: {
        title: 'Order Being Prepared',
        message: `Your order #${order.orderNumber} is being prepared`,
        type: 'ORDER_PREPARING',
      },
      OUT_FOR_DELIVERY: {
        title: 'Order Out for Delivery',
        message: `Your order #${order.orderNumber} is on its way!`,
        type: 'ORDER_OUT_FOR_DELIVERY',
      },
      READY_FOR_PICKUP: {
        title: 'Order Ready for Pickup',
        message: `Your order #${order.orderNumber} is ready for pickup at ${order.pharmacy.name}`,
        type: 'ORDER_READY_FOR_PICKUP',
      },
      DELIVERED: {
        title: 'Order Delivered',
        message: `Your order #${order.orderNumber} has been delivered`,
        type: 'ORDER_DELIVERED',
      },
      CANCELLED: {
        title: 'Order Cancelled',
        message: `Order #${order.orderNumber} has been cancelled`,
        type: 'ORDER_CANCELLED',
      },
    };

    const notification = notificationMap[order.status];
    if (notification) {
      // In-app notification
      await this.notificationsService.create({
        patientId: order.patientId,
        orderId: order.id,
        ...notification,
      });

      // Email notification — send to patient if patient email is available
      try {
        const patientUser = order.patient?.user;
        const patientName = order.patient
          ? `${order.patient.firstName} ${order.patient.lastName}`
          : 'Customer';
        const emailTarget = patientUser?.email ?? order.patient?.email;

        if (emailTarget) {
          await this.notificationsService.sendOrderStatusEmail({
            email: emailTarget,
            name: patientName,
            orderNumber: order.orderNumber,
            status: order.status,
            message: notification.message,
          });
        }
      } catch (emailErr) {
        // Never block the main flow due to email failure
        console.error(
          '❌ Failed to send order status email:',
          emailErr?.message,
        );
      }
    }
  }

  async confirmDelivery(orderId: string, userId: string) {
    const order = await this.findById(orderId);
    const patient = await this.patientsService.findByUserId(userId);

    if (order.patientId !== patient.id) {
      throw new ForbiddenException();
    }

    if (order.status !== 'OUT_FOR_DELIVERY') {
      throw new BadRequestException('Invalid state');
    }

    const updated = await this.prisma.order.update({
      where: { id: orderId },
      data: { status: 'DELIVERED' },
    });

    await this.sendStatusNotification(updated);

    return updated;
  }

  async handlePaymentSuccess(orderId: string) {
    return await this.prisma.$transaction(
      async (tx) => {
        const order = await tx.order.findUnique({
          where: { id: orderId },
          include: { orderItems: true },
        });

        if (!order) throw new NotFoundException('Order not found');

        // Prevent double processing
        if (order.paymentStatus === 'COMPLETED') {
          return order; // Already processed
        }

        // Stock was already reserved during order creation (Line 85).
        // No need to reduce it again here.

        // A payment that lands after cancellation must not revive the order:
        // its stock was already restored, so reviving it would oversell.
        // Conditional write (not CANCELLED, not already paid) so it also
        // cannot race a concurrent cancel.
        const { count } = await tx.order.updateMany({
          where: {
            id: orderId,
            status: { not: 'CANCELLED' },
            paymentStatus: { not: 'COMPLETED' },
          },
          data: {
            // ready for pharmacy to prepare
            status: 'PENDING',
            paymentStatus: 'COMPLETED',
          },
        });

        const current = await tx.order.findUniqueOrThrow({
          where: { id: orderId },
        });
        if (count === 0 && current.status === 'CANCELLED') {
          // Money was received for a cancelled order: needs a refund.
          this.logger.warn(
            `Payment received for CANCELLED order ${orderId}; order left cancelled, refund required.`,
          );
        }
        return current;
      },
      {
        timeout: 20000, // Increased for remote Supabase latency
      },
    );
  }
}
