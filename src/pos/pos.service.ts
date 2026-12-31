// backend/src/pos/pos.service.ts

import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePosSaleDto, PosApprovalDto } from './dto/create-pos-sale.dto';
import { UpdatePosSettingsDto } from './dto/update-pos-settings.dto';
import { StaffService } from '../staff/staff.service';
import { AuditService } from '../audit/audit.service';
import { ConfigService } from '@nestjs/config';

type Tx = Prisma.TransactionClient;

/** Cap used when a pharmacy has never set one (matches the column default). */
export const DEFAULT_POS_DISCOUNT_CAP_PERCENT = 10;
const APPROVAL_LOCK_MAX_FAILURES = 5;
const APPROVAL_LOCK_WINDOW_MS = 10 * 60 * 1000;
const DISCOUNT_REASON_MIN = 3;

/** Error with a stable machine-readable `code` (the global filter passes it through). */
function coded(
  Ex: new (body: Record<string, unknown>) => HttpException,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return new Ex({ message, code, ...extra });
}

type ApproverPurpose = 'DISCOUNT' | 'RX';

interface DiscountAudit {
  percent: Prisma.Decimal;
  reason: string;
  approvedById: string;
}
interface RxAudit {
  basis: 'PRESCRIPTION' | 'PHARMACIST';
  confirmedById: string;
}

@Injectable()
export class PosService {
  constructor(
    private prisma: PrismaService,
    private staffService: StaffService,
    private auditService: AuditService,
    private configService: ConfigService,
  ) {}

  // ──────────────────────────────────────────
  // Resolve the branch for a staff member (staff record or branch manager)
  // ──────────────────────────────────────────
  private async resolveBranchId(staffUserId: string): Promise<string> {
    const staff = await this.staffService
      .findByUserId(staffUserId)
      .catch(() => null);
    const branchManager = await this.prisma.branch.findFirst({
      where: { managerId: staffUserId },
    });

    const branchId = staff?.branchId ?? branchManager?.id;
    if (!branchId) {
      throw new ForbiddenException('Staff member is not assigned to a branch');
    }
    return branchId;
  }

  // ──────────────────────────────────────────
  // Process a walk-in POS sale
  // ──────────────────────────────────────────
  async createSale(
    staffUserId: string,
    dto: CreatePosSaleDto,
    callerRole?: string,
  ) {
    const branchId = await this.resolveBranchId(staffUserId);

    // Optional: validate prescription if supplied
    if (dto.prescriptionId) {
      const rx = await this.prisma.prescription.findUnique({
        where: { id: dto.prescriptionId },
      });
      if (!rx) throw new NotFoundException('Prescription not found');
      if (rx.status !== 'APPROVED') {
        throw new BadRequestException(
          'Prescription must be APPROVED before use in a POS sale',
        );
      }
      // A prescription tagged to another branch cannot be used here.
      if (rx.branchId && rx.branchId !== branchId) {
        throw new ForbiddenException(
          'Prescription does not belong to this branch',
        );
      }
    }

    // Process inside a transaction: check stock, deduct atomically, create sale
    const sale = await this.prisma.$transaction(async (tx: Tx) => {
      let subtotal = new Prisma.Decimal(0);
      const rxItemNames: string[] = [];
      const saleItems: {
        medicationId: string;
        name: string;
        quantity: number;
        unitPrice: Prisma.Decimal;
        total: Prisma.Decimal;
      }[] = [];

      for (const item of dto.items) {
        const med = await tx.medication.findFirst({
          where: { id: item.medicationId, branchId },
        });
        if (!med) {
          throw new NotFoundException(
            `Medication ${item.medicationId} not found in this branch`,
          );
        }

        // ATOMIC stock deduction — the update only succeeds if enough stock remains,
        // which prevents concurrent checkouts from overselling into negative stock.
        const deducted = await tx.medication.updateMany({
          where: { id: med.id, branchId, quantity: { gte: item.quantity } },
          data: { quantity: { decrement: item.quantity } },
        });
        if (deducted.count === 0) {
          const current = await tx.medication.findUnique({
            where: { id: med.id },
            select: { quantity: true },
          });
          throw new BadRequestException(
            `Insufficient stock for "${med.name}". Available: ${current?.quantity ?? 0}`,
          );
        }

        if (med.requiresPrescription) rxItemNames.push(med.name);

        const unitPrice = new Prisma.Decimal(med.price);
        const lineTotal = unitPrice.mul(item.quantity);
        subtotal = subtotal.add(lineTotal);

        saleItems.push({
          medicationId: med.id,
          name: med.name,
          quantity: item.quantity,
          unitPrice,
          total: lineTotal,
        });
      }

      const discount = new Prisma.Decimal(dto.discount ?? 0);
      if (discount.isNeg() || discount.gt(subtotal)) {
        throw new BadRequestException(
          'Discount must be between 0 and the sale subtotal',
        );
      }
      const total = Prisma.Decimal.max(
        subtotal.sub(discount),
        new Prisma.Decimal(0),
      );

      // Discount rules: mandatory reason, per-pharmacy cap, manager approval above the cap.
      const discountAudit = await this.checkDiscount({
        staffUserId,
        callerRole,
        branchId,
        dto,
        subtotal,
        discount,
      });
      // Prescription-only items need a prescription or a pharmacist confirmation.
      const rxAudit = await this.checkPrescriptionOnly({
        staffUserId,
        callerRole,
        branchId,
        dto,
        rxItemNames,
      });

      const amountReceived = new Prisma.Decimal(dto.amountReceived);
      const change = Prisma.Decimal.max(
        amountReceived.sub(total),
        new Prisma.Decimal(0),
      );

      if (amountReceived.lt(total)) {
        throw new BadRequestException(
          `Amount received (${amountReceived}) is less than total (${total})`,
        );
      }

      // Generate a readable sale number: POS-YYYYMMDD-XXXX (retry on unique collision)
      const today = new Date();
      const dateStr = today.toISOString().slice(0, 10).replace(/-/g, '');
      const dayStart = new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate(),
      );

      let created: Awaited<ReturnType<typeof this.createSaleRecord>> | null =
        null;
      for (let attempt = 0; attempt < 3 && !created; attempt++) {
        const count = await tx.posSale.count({
          where: { branchId, createdAt: { gte: dayStart } },
        });
        const saleNumber = `POS-${dateStr}-${String(count + 1 + attempt).padStart(4, '0')}`;
        try {
          created = await this.createSaleRecord(tx, {
            saleNumber,
            branchId,
            staffId: staffUserId,
            dto,
            subtotal,
            discount,
            total,
            change,
            saleItems,
            discountAudit,
            rxAudit,
          });
        } catch (e) {
          // Unique violation on saleNumber (P2002) — retry with next sequence
          if (
            e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002'
          ) {
            continue;
          }
          throw e;
        }
      }
      if (!created) {
        throw new BadRequestException(
          'Could not allocate a unique sale number — try again',
        );
      }
      return created;
    });

    // Audit trail (outside the transaction — best-effort)
    await this.auditService
      .log({
        actorId: staffUserId,
        action: 'POS_SALE',
        targetType: 'PosSale',
        targetId: sale.id,
        outcome: 'SUCCESS',
        metadata: {
          saleNumber: sale.saleNumber,
          total: sale.total.toString(),
          paymentMethod: sale.paymentMethod,
          ...(sale.discountReason != null && {
            discount: {
              amount: sale.discount.toString(),
              percent: sale.discountPercent?.toString(),
              reason: sale.discountReason,
              approvedById: sale.discountApprovedById,
              selfApproved: sale.discountApprovedById === staffUserId,
            },
          }),
          ...(sale.rxBasis != null && {
            prescriptionOnly: {
              basis: sale.rxBasis,
              confirmedById: sale.rxConfirmedById,
              prescriptionId: sale.prescriptionId,
            },
          }),
          items: sale.items.map((i) => ({
            medicationId: i.medicationId,
            name: i.name,
            quantity: i.quantity,
            total: i.total.toString(),
          })),
        },
      })
      .catch(() => undefined);

    if (sale.discountReason != null) {
      // Dedicated, easy-to-filter record of every discount given.
      await this.auditService
        .log({
          actorId: staffUserId,
          actorRole: callerRole,
          action: 'POS_DISCOUNT',
          targetType: 'PosSale',
          targetId: sale.id,
          outcome: 'SUCCESS',
          metadata: {
            saleNumber: sale.saleNumber,
            amount: sale.discount.toString(),
            percent: sale.discountPercent?.toString(),
            reason: sale.discountReason,
            approvedById: sale.discountApprovedById,
            selfApproved: sale.discountApprovedById === staffUserId,
          },
        })
        .catch(() => undefined);
    }

    return {
      ...sale,
      receipt: this.buildReceipt(sale),
    };
  }

  // ──────────────────────────────────────────
  // Discount rules
  // ──────────────────────────────────────────
  private async checkDiscount(args: {
    staffUserId: string;
    callerRole?: string;
    branchId: string;
    dto: CreatePosSaleDto;
    subtotal: Prisma.Decimal;
    discount: Prisma.Decimal;
  }): Promise<DiscountAudit | null> {
    const { discount, subtotal, dto } = args;
    if (!discount.gt(0)) return null;

    const reason = (dto.discountReason ?? '').trim();
    if (reason.length < DISCOUNT_REASON_MIN) {
      throw coded(
        BadRequestException,
        'DISCOUNT_REASON_REQUIRED',
        'A reason is required for every discount',
      );
    }

    const ctx = await this.getBranchContext(args.branchId);
    const cap = new Prisma.Decimal(
      ctx.pharmacy.posDiscountCapPercent ?? DEFAULT_POS_DISCOUNT_CAP_PERCENT,
    );
    // Exact decimal comparison: discount / subtotal > cap / 100
    const overCap = discount.mul(100).gt(subtotal.mul(cap));
    const percent = discount
      .mul(100)
      .div(subtotal)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

    let approvedById = args.staffUserId;
    if (overCap && args.callerRole !== 'BRANCH_MANAGER') {
      if (!dto.approval) {
        throw coded(
          ForbiddenException,
          'DISCOUNT_APPROVAL_REQUIRED',
          `A discount above ${cap.toString()}% needs manager approval`,
          {
            capPercent: Number(cap),
            requestedPercent: Number(percent),
          },
        );
      }
      approvedById = await this.verifyApprover(
        args.staffUserId,
        args.branchId,
        dto.approval,
        'DISCOUNT',
        ctx,
      );
    }
    return { percent, reason, approvedById };
  }

  // ──────────────────────────────────────────
  // Prescription-only rules
  // ──────────────────────────────────────────
  private async checkPrescriptionOnly(args: {
    staffUserId: string;
    callerRole?: string;
    branchId: string;
    dto: CreatePosSaleDto;
    rxItemNames: string[];
  }): Promise<RxAudit | null> {
    const { dto } = args;
    if (args.rxItemNames.length === 0) return null;

    // A valid, approved prescription (checked at the top of createSale) is the preferred reference.
    if (dto.prescriptionId) {
      return { basis: 'PRESCRIPTION', confirmedById: args.staffUserId };
    }

    if (dto.pharmacistConfirmed === true) {
      if (
        args.callerRole === 'PHARMACIST' ||
        args.callerRole === 'BRANCH_MANAGER'
      ) {
        return { basis: 'PHARMACIST', confirmedById: args.staffUserId };
      }
      if (dto.approval) {
        const confirmedById = await this.verifyApprover(
          args.staffUserId,
          args.branchId,
          dto.approval,
          'RX',
        );
        return { basis: 'PHARMACIST', confirmedById };
      }
    }

    throw coded(
      BadRequestException,
      'RX_REQUIRED',
      `Prescription required for: ${args.rxItemNames.join(', ')}. Add an approved prescription, or have a pharmacist confirm.`,
      { items: args.rxItemNames },
    );
  }

  // ──────────────────────────────────────────
  // Approver sign-in check (manager override at the counter)
  // ──────────────────────────────────────────
  private dummyHash?: string;

  private async verifyApprover(
    actorId: string,
    branchId: string,
    approval: PosApprovalDto,
    purpose: ApproverPurpose,
    ctx?: Awaited<ReturnType<PosService['getBranchContext']>>,
  ): Promise<string> {
    const since = new Date(Date.now() - APPROVAL_LOCK_WINDOW_MS);
    const failures = await this.prisma.auditLog.count({
      where: {
        actorId,
        action: 'POS_APPROVAL_FAILED',
        createdAt: { gte: since },
      },
    });
    if (failures >= APPROVAL_LOCK_MAX_FAILURES) {
      throw new HttpException(
        {
          message: 'Too many failed approvals. Try again in a few minutes.',
          code: 'APPROVAL_LOCKED',
          retryAfterSeconds: 600,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const branch = ctx ?? (await this.getBranchContext(branchId));
    const email = approval.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, role: true, password: true, isActive: true },
    });

    // Always run one bcrypt comparison so timing does not reveal whether the email exists.
    this.dummyHash ??= bcrypt.hashSync('pos-approval-placeholder', 10);
    const passwordOk = await bcrypt.compare(
      approval.password,
      user?.password ?? this.dummyHash,
    );

    let allowed = false;
    if (user && user.isActive !== false && passwordOk) {
      if (user.role === 'BRANCH_MANAGER') {
        allowed = branch.managerId === user.id;
      } else if (user.role === 'PHARMACY' && purpose === 'DISCOUNT') {
        allowed = branch.pharmacy.userId === user.id;
      } else if (user.role === 'PHARMACIST' && purpose === 'RX') {
        const staff = await this.prisma.staff.findUnique({
          where: { userId: user.id },
          select: { branchId: true },
        });
        allowed = staff?.branchId === branchId;
      }
    }

    if (!allowed || !user) {
      await this.auditService
        .log({
          actorId,
          action: 'POS_APPROVAL_FAILED',
          targetType: 'Branch',
          targetId: branchId,
          outcome: 'FAILURE',
          metadata: { purpose },
        })
        .catch(() => undefined);
      throw coded(
        ForbiddenException,
        'APPROVAL_INVALID',
        'The approval could not be confirmed. Check the sign-in and that the approver has the right role at this branch.',
      );
    }
    return user.id;
  }

  private async getBranchContext(branchId: string) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: {
        managerId: true,
        pharmacyId: true,
        pharmacy: { select: { userId: true, posDiscountCapPercent: true } },
      },
    });
    if (!branch) throw new NotFoundException('Branch not found');
    return branch;
  }

  // ──────────────────────────────────────────
  // Per-pharmacy POS settings (discount cap)
  // ──────────────────────────────────────────
  private async resolvePharmacy(userId: string, role?: string) {
    if (role === 'PHARMACY') {
      const pharmacy = await this.prisma.pharmacy.findUnique({
        where: { userId },
        select: { id: true, posDiscountCapPercent: true },
      });
      if (!pharmacy) throw new ForbiddenException('No pharmacy for this account');
      return pharmacy;
    }
    const branchId = await this.resolveBranchId(userId);
    const ctx = await this.getBranchContext(branchId);
    return {
      id: ctx.pharmacyId,
      posDiscountCapPercent: ctx.pharmacy.posDiscountCapPercent,
    };
  }

  async getSettings(userId: string, role?: string) {
    const pharmacy = await this.resolvePharmacy(userId, role);
    return {
      discountCapPercent: Number(
        pharmacy.posDiscountCapPercent ?? DEFAULT_POS_DISCOUNT_CAP_PERCENT,
      ),
      canEdit: role === 'PHARMACY' || role === 'BRANCH_MANAGER',
    };
  }

  async updateSettings(
    userId: string,
    role: string | undefined,
    dto: UpdatePosSettingsDto,
  ) {
    if (role !== 'PHARMACY' && role !== 'BRANCH_MANAGER') {
      throw new ForbiddenException(
        'Only the pharmacy owner or a branch manager can change POS settings',
      );
    }
    const pharmacy = await this.resolvePharmacy(userId, role);
    const previous = Number(
      pharmacy.posDiscountCapPercent ?? DEFAULT_POS_DISCOUNT_CAP_PERCENT,
    );
    await this.prisma.pharmacy.update({
      where: { id: pharmacy.id },
      data: { posDiscountCapPercent: new Prisma.Decimal(dto.discountCapPercent) },
    });
    await this.auditService
      .log({
        actorId: userId,
        actorRole: role,
        action: 'POS_SETTINGS_UPDATED',
        targetType: 'Pharmacy',
        targetId: pharmacy.id,
        outcome: 'SUCCESS',
        metadata: {
          discountCapPercent: { from: previous, to: dto.discountCapPercent },
        },
      })
      .catch(() => undefined);
    return { discountCapPercent: dto.discountCapPercent, canEdit: true };
  }

  private async createSaleRecord(
    tx: Tx,
    args: {
      saleNumber: string;
      branchId: string;
      staffId: string;
      dto: CreatePosSaleDto;
      subtotal: Prisma.Decimal;
      discount: Prisma.Decimal;
      total: Prisma.Decimal;
      change: Prisma.Decimal;
      discountAudit: DiscountAudit | null;
      rxAudit: RxAudit | null;
      saleItems: {
        medicationId: string;
        name: string;
        quantity: number;
        unitPrice: Prisma.Decimal;
        total: Prisma.Decimal;
      }[];
    },
  ) {
    return tx.posSale.create({
      data: {
        saleNumber: args.saleNumber,
        branchId: args.branchId,
        staffId: args.staffId,
        patientName: args.dto.patientName,
        patientPhone: args.dto.patientPhone,
        patientId: args.dto.patientId,
        prescriptionId: args.dto.prescriptionId,
        notes: args.dto.notes,
        subtotal: args.subtotal,
        discount: args.discount,
        total: args.total,
        paymentMethod: args.dto.paymentMethod,
        amountReceived: args.dto.amountReceived,
        change: args.change,
        discountPercent: args.discountAudit?.percent ?? null,
        discountReason: args.discountAudit?.reason ?? null,
        discountApprovedById: args.discountAudit?.approvedById ?? null,
        rxBasis: args.rxAudit?.basis ?? null,
        rxConfirmedById: args.rxAudit?.confirmedById ?? null,
        items: {
          create: args.saleItems,
        },
      },
      include: {
        items: true,
        branch: { select: { name: true, address: true, phone: true } },
      },
    });
  }

  // ──────────────────────────────────────────
  // Get POS sales for the staff's branch
  // ──────────────────────────────────────────
  async getSales(
    staffUserId: string,
    filters: {
      date?: string;
      paymentMethod?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    const branchId = await this.resolveBranchId(staffUserId);

    const where: Prisma.PosSaleWhereInput = { branchId };

    if (filters.date) {
      const d = new Date(filters.date);
      where.createdAt = {
        gte: new Date(d.getFullYear(), d.getMonth(), d.getDate()),
        lt: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1),
      };
    }

    if (filters.paymentMethod) {
      where.paymentMethod = filters.paymentMethod as never;
    }

    const [sales, total] = await this.prisma.$transaction([
      this.prisma.posSale.findMany({
        where,
        include: {
          items: { include: { medication: { select: { name: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(filters.limit ?? 50, 1), 200),
        skip: Math.max(filters.offset ?? 0, 0),
      }),
      this.prisma.posSale.count({ where }),
    ]);

    return { sales, total };
  }

  // ──────────────────────────────────────────
  // Get a single POS sale by ID
  // ──────────────────────────────────────────
  async getSaleById(staffUserId: string, id: string) {
    const branchId = await this.resolveBranchId(staffUserId);
    // Tenant scope: only sales of the caller's own branch are visible.
    const sale = await this.prisma.posSale.findFirst({
      where: { id, branchId },
      include: {
        items: true,
        branch: { select: { name: true, address: true, phone: true } },
      },
    });
    if (!sale) throw new NotFoundException('POS sale not found');
    return { ...sale, receipt: this.buildReceipt(sale) };
  }

  // ──────────────────────────────────────────
  // Branch daily summary
  // ──────────────────────────────────────────
  async getDailySummary(staffUserId: string, date?: string) {
    const branchId = await this.resolveBranchId(staffUserId);

    const d = date ? new Date(date) : new Date();
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);

    const sales = await this.prisma.posSale.findMany({
      where: { branchId, createdAt: { gte: start, lt: end } },
      include: { items: true },
    });

    const totalRevenue = sales.reduce(
      (sum, s) => sum.add(s.total),
      new Prisma.Decimal(0),
    );
    const totalTransactions = sales.length;
    const totalItemsSold = sales.reduce(
      (sum, s) => sum + s.items.reduce((a, i) => a + i.quantity, 0),
      0,
    );

    const byPaymentMethod: Record<string, { count: number; amount: string }> =
      {};
    for (const s of sales) {
      const pm = s.paymentMethod;
      if (!byPaymentMethod[pm]) byPaymentMethod[pm] = { count: 0, amount: '0' };
      byPaymentMethod[pm].count += 1;
      byPaymentMethod[pm].amount = new Prisma.Decimal(
        byPaymentMethod[pm].amount,
      )
        .add(s.total)
        .toString();
    }

    return {
      date: start.toISOString().slice(0, 10),
      branchId,
      totalRevenue: totalRevenue.toString(),
      totalTransactions,
      totalItemsSold,
      byPaymentMethod,
    };
  }

  // ──────────────────────────────────────────
  // Build a receipt object from a sale
  // ──────────────────────────────────────────
  private buildReceipt(sale: {
    saleNumber: string;
    createdAt: Date;
    patientName?: string | null;
    patientPhone?: string | null;
    subtotal: Prisma.Decimal | number;
    discount: Prisma.Decimal | number;
    total: Prisma.Decimal | number;
    paymentMethod: string;
    amountReceived: Prisma.Decimal | number;
    change: Prisma.Decimal | number;
    items: {
      name: string;
      quantity: number;
      unitPrice: Prisma.Decimal | number;
      total: Prisma.Decimal | number;
    }[];
    branch?: { name: string; address: string; phone: string } | null;
  }) {
    const dec = (v: Prisma.Decimal | number) =>
      v instanceof Prisma.Decimal ? Number(v) : v;

    // Tax line (informational until URA EFRIS lands — Task 4). 0 by default.
    const taxRate = Number(this.configService.get('POS_TAX_RATE') ?? 0);
    const taxAmount = Math.round(dec(sale.total) * taxRate * 100) / 100;

    return {
      receiptNumber: sale.saleNumber,
      date: sale.createdAt,
      receiptType: 'WALK_IN_POS',
      pharmacy: {
        name: sale.branch?.name ?? 'E-Vuze Pharmacy',
        address: sale.branch?.address ?? '',
        phone: sale.branch?.phone ?? '',
      },
      customer: {
        name: sale.patientName ?? 'Walk-in Customer',
        phone: sale.patientPhone ?? '',
      },
      items: sale.items.map((i) => ({
        name: i.name,
        qty: i.quantity,
        unitPrice: dec(i.unitPrice),
        total: dec(i.total),
      })),
      subtotal: dec(sale.subtotal),
      discount: dec(sale.discount),
      total: dec(sale.total),
      taxRate,
      taxAmount,
      paymentMethod: sale.paymentMethod,
      amountReceived: dec(sale.amountReceived),
      change: dec(sale.change),
    };
  }
}
