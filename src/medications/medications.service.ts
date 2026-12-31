// backend/src/medications/medications.service.ts

import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import {
  ListPage,
  ListPageParams,
  toListPage,
} from '../common/utils/pagination';
import { PharmaciesService } from '../pharmacies/pharmacies.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StaffService } from '../staff/staff.service';
import {
  CreateMedicationDto,
  UpdateMedicationDto,
  SearchMedicationsDto,
  BulkCreateMedicationDto,
} from './dto';

export const SUGGEST_MIN_LEN = 2;
export const SUGGEST_MAX_LEN = 60;
export const SUGGEST_LIMIT = 8;
const SUGGEST_CANDIDATES = 100;

export interface MedicineSuggestion {
  text: string;
  kind: 'medicine' | 'registry';
  medicationId?: string;
}

/** 0 = starts with q, 1 = a later word starts with q, 2 = contains q, -1 = no match. */
function matchTier(text: string, q: string): number {
  const t = text.toLowerCase();
  const i = t.indexOf(q);
  if (i < 0) return -1;
  if (i === 0) return 0;
  return /[\s\-/(,]/.test(t[i - 1]) ? 1 : 2;
}

/** Rank, dedupe case-insensitively (a stocked medicine wins over a registry entry), cap at 8. */
export function rankSuggestions(
  candidates: MedicineSuggestion[],
  rawQuery: string,
): MedicineSuggestion[] {
  const q = rawQuery.trim().toLowerCase();
  const best = new Map<string, { s: MedicineSuggestion; tier: number }>();
  for (const c of candidates) {
    const text = c.text?.trim();
    if (!text) continue;
    const tier = matchTier(text, q);
    if (tier < 0) continue;
    const key = text.toLowerCase();
    const prev = best.get(key);
    if (!prev || (prev.s.kind === 'registry' && c.kind === 'medicine')) {
      // explicit allow-list copy: nothing but text/kind/medicationId can leave this function
      const s: MedicineSuggestion = { text, kind: c.kind };
      if (c.kind === 'medicine' && c.medicationId)
        s.medicationId = c.medicationId;
      best.set(key, { s, tier });
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        (a.s.kind === b.s.kind ? 0 : a.s.kind === 'medicine' ? -1 : 1) ||
        a.s.text.length - b.s.text.length ||
        a.s.text.localeCompare(b.s.text),
    )
    .slice(0, SUGGEST_LIMIT)
    .map((x) => x.s);
}

const PUBLIC_PHARMACY_SELECT = {
  id: true,
  name: true,
  address: true,
  phone: true,
  latitude: true,
  longitude: true,
} as const;

const PUBLIC_BRANCH_SELECT = {
  id: true,
  name: true,
  address: true,
  latitude: true,
  longitude: true,
} as const;

/** Fields any caller may see about a medication. Add here deliberately; never `include`. */
const PUBLIC_MEDICATION_SELECT = {
  id: true,
  name: true,
  chemicalName: true,
  description: true,
  category: true,
  price: true,
  quantity: true, // reduced to `inStock` for anonymous callers by toPublicMedication
  requiresPrescription: true,
  imageUrl: true,
  pharmacyId: true,
  branchId: true,
  pharmacy: { select: PUBLIC_PHARMACY_SELECT },
  branch: { select: PUBLIC_BRANCH_SELECT },
} as const;

/** Public fields plus the stock-management fields shown to the owning pharmacy side. */
const MEDICATION_DETAIL_SELECT = {
  ...PUBLIC_MEDICATION_SELECT,
  manufacturer: true,
  lowStockThreshold: true,
  batchNumber: true,
  expiryDate: true,
  createdAt: true,
  updatedAt: true,
  pharmacy: { select: { ...PUBLIC_PHARMACY_SELECT, status: true } },
  branch: { select: { ...PUBLIC_BRANCH_SELECT, isActive: true } },
} as const;

const MANAGING_ROLES = new Set([
  'PHARMACY',
  'BRANCH_MANAGER',
  'PHARMACIST',
  'CASHIER',
]);

/** Allow-list projection. `quantity` is only kept for signed-in callers. */
export function toPublicMedication(m: any, signedIn: boolean) {
  const out: Record<string, unknown> = {
    id: m.id,
    name: m.name,
    chemicalName: m.chemicalName,
    description: m.description,
    category: m.category,
    price: m.price,
    requiresPrescription: m.requiresPrescription,
    imageUrl: m.imageUrl,
    inStock: m.quantity > 0,
    pharmacyId: m.pharmacyId,
    branchId: m.branchId,
    pharmacy: m.pharmacy && {
      id: m.pharmacy.id,
      name: m.pharmacy.name,
      address: m.pharmacy.address,
      phone: m.pharmacy.phone,
      latitude: m.pharmacy.latitude,
      longitude: m.pharmacy.longitude,
    },
    branch: m.branch && {
      id: m.branch.id,
      name: m.branch.name,
      address: m.branch.address,
      latitude: m.branch.latitude,
      longitude: m.branch.longitude,
    },
  };
  if (signedIn) out.quantity = m.quantity;
  return out;
}

@Injectable()
export class MedicationsService {
  constructor(
    private prisma: PrismaService,
    private pharmaciesService: PharmaciesService,
    private notificationsService: NotificationsService,
    private staffService: StaffService,
  ) {}

  // Helper to resolve Pharmacy and Branch for Owners, Managers, and Staff
  async resolvePharmacyAndBranch(userId: string): Promise<{
    pharmacyId: string;
    branchId: string | null;
    isStaffOrManager: boolean;
  }> {
    try {
      const pharmacy = await this.pharmaciesService.findByUserId(userId);
      return {
        pharmacyId: pharmacy.id,
        branchId: null,
        isStaffOrManager: false,
      };
    } catch {}

    const managerBranch = await this.prisma.branch.findUnique({
      where: { managerId: userId },
    });
    if (managerBranch) {
      return {
        pharmacyId: managerBranch.pharmacyId,
        branchId: managerBranch.id,
        isStaffOrManager: true,
      };
    }

    try {
      const staff = await this.staffService.findByUserId(userId);
      return {
        pharmacyId: staff.branch.pharmacyId,
        branchId: staff.branch.id,
        isStaffOrManager: true,
      };
    } catch {
      throw new ForbiddenException(
        'User is not authorized to access medications',
      );
    }
  }

  // Create medication (Pharmacy, Manager, and Staff)
  async create(userId: string, dto: CreateMedicationDto) {
    const {
      pharmacyId,
      branchId: staffBranchId,
      isStaffOrManager,
    } = await this.resolvePharmacyAndBranch(userId);

    // FIX: Verify branch belongs to pharmacy
    const branch = await this.prisma.branch.findFirst({
      where: {
        id: dto.branchId,
        pharmacyId: pharmacyId,
        isActive: true, // Only allow active branches
      },
    });

    if (!branch) {
      throw new BadRequestException(
        'Invalid branch or branch does not belong to your pharmacy',
      );
    }

    if (isStaffOrManager && staffBranchId !== branch.id) {
      throw new ForbiddenException(
        'You can only create medications for your own branch',
      );
    }

    // Check if medication with same name already exists for this branch
    const existingMedication = await this.prisma.medication.findFirst({
      where: {
        branchId: dto.branchId,
        OR: [
          { name: { equals: dto.name, mode: 'insensitive' } },
          { chemicalName: { equals: dto.chemicalName, mode: 'insensitive' } },
        ],
      },
    });

    // If medication exists in this branch, add to the quantity instead of creating a new one
    if (existingMedication) {
      return this.prisma.medication.update({
        where: { id: existingMedication.id },
        data: {
          quantity: {
            increment: dto.quantity,
          },
          // Optionally update other fields if provided
          price: dto.price ?? existingMedication.price,
          chemicalName: dto.chemicalName ?? existingMedication.chemicalName,
          description: dto.description ?? existingMedication.description,
          category: dto.category ?? existingMedication.category,
          lowStockThreshold:
            dto.lowStockThreshold ?? existingMedication.lowStockThreshold,
          imageUrl: dto.imageUrl ?? existingMedication.imageUrl,
        },
        include: {
          pharmacy: {
            select: { name: true },
          },
          branch: {
            select: { name: true, address: true },
          },
        },
      });
    }

    // Check if registry ID is provided
    let registryData = null;
    if (dto.registryId) {
      registryData = await this.prisma.medicationRegistry.findUnique({
        where: { id: dto.registryId },
      });

      if (!registryData) {
        throw new NotFoundException('Registry medication not found');
      }
    }

    // Create new medication if it doesn't exist
    return this.prisma.medication.create({
      data: {
        name: registryData ? registryData.brandName : dto.name,
        chemicalName: registryData
          ? registryData.genericName
          : dto.chemicalName,
        description: registryData
          ? `${registryData.dosageForm} - ${registryData.dosageStrength}. Manufactured by ${registryData.manufacturerName}.`
          : dto.description,
        category: dto.category, // Category still needs to be provided manually or mapped
        price: dto.price,
        quantity: dto.quantity,
        lowStockThreshold: dto.lowStockThreshold ?? 10,
        requiresPrescription: dto.requiresPrescription,
        imageUrl: dto.imageUrl,
        pharmacyId: pharmacyId,
        branchId: dto.branchId,
        registryId: dto.registryId, // Link to registry
      },
      include: {
        pharmacy: {
          select: { name: true },
        },
        branch: {
          select: { name: true, address: true },
        },
      },
    });
  }

  // Get all medications for a pharmacy by pharmacy ID
  async findByPharmacy(pharmacyId: string) {
    return this.prisma.medication.findMany({
      where: { pharmacyId },
      include: {
        branch: {
          select: { name: true, address: true },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  // Get all medications for a pharmacy by user ID
  async findByPharmacyUserId(userId: string) {
    const { pharmacyId, branchId } =
      await this.resolvePharmacyAndBranch(userId);
    if (branchId) {
      return this.findByBranch(branchId);
    }
    return this.findByPharmacy(pharmacyId);
  }

  /**
   * Opt-in paged variant of findByPharmacyUserId (same rows, same name order).
   * The inventory screens and POS search load the whole list client-side, so the
   * un-paged call keeps returning everything; paging only applies when a client
   * passes limit/cursor.
   */
  async findByPharmacyUserIdPage(
    userId: string,
    page: ListPageParams,
  ): Promise<ListPage<any>> {
    const { pharmacyId, branchId } =
      await this.resolvePharmacyAndBranch(userId);
    const where = branchId ? { branchId } : { pharmacyId };
    const [rows, total] = await Promise.all([
      this.prisma.medication.findMany({
        where,
        include: branchId
          ? {
              pharmacy: { select: { name: true } },
              branch: { select: { name: true, address: true } },
            }
          : { branch: { select: { name: true, address: true } } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.medication.count({ where }),
    ]);
    return toListPage(rows, page.take, total);
  }

  // Get medications by branch
  async findByBranch(branchId: string) {
    return this.prisma.medication.findMany({
      where: { branchId },
      include: {
        pharmacy: {
          select: { name: true },
        },
        branch: {
          select: { name: true, address: true },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  // Get medication by ID (internal: full row, never return this over HTTP)
  async findById(id: string) {
    const medication = await this.prisma.medication.findUnique({
      where: { id },
      include: {
        pharmacy: true,
        branch: true,
      },
    });

    if (!medication) {
      throw new NotFoundException('Medication not found');
    }

    return medication;
  }

  // Update medication
  async update(id: string, userId: string, dto: UpdateMedicationDto) {
    const medication = await this.findById(id);
    const {
      pharmacyId,
      branchId: staffBranchId,
      isStaffOrManager,
    } = await this.resolvePharmacyAndBranch(userId);

    if (medication.pharmacyId !== pharmacyId) {
      throw new ForbiddenException('You can only update your own medications');
    }

    if (isStaffOrManager && medication.branchId !== staffBranchId) {
      throw new ForbiddenException(
        'You can only update medications in your own branch',
      );
    }

    // If updating branchId, verify it belongs to pharmacy
    if (dto.branchId && dto.branchId !== medication.branchId) {
      if (isStaffOrManager) {
        throw new ForbiddenException(
          'Staff members cannot move medications between branches',
        );
      }

      const branch = await this.prisma.branch.findFirst({
        where: {
          id: dto.branchId,
          pharmacyId: pharmacyId,
          isActive: true,
        },
      });

      if (!branch) {
        throw new BadRequestException(
          'Invalid branch or branch does not belong to your pharmacy',
        );
      }
    }

    // If updating the name, check for duplicates in the same branch
    if (dto.name) {
      const targetBranchId = dto.branchId || medication.branchId;

      const existingMedication = await this.prisma.medication.findFirst({
        where: {
          branchId: targetBranchId,
          pharmacyId: pharmacyId,
          name: {
            equals: dto.name,
            mode: 'insensitive',
          },
          NOT: {
            id: id, // Exclude current medication
          },
        },
      });

      if (existingMedication) {
        throw new ConflictException(
          `A medication with the name "${dto.name}" already exists in this branch`,
        );
      }
    }

    return this.prisma.medication.update({
      where: { id },
      data: dto,
      include: {
        pharmacy: {
          select: { name: true },
        },
        branch: {
          select: { name: true, address: true },
        },
      },
    });
  }

  // Delete medication
  async delete(id: string, userId: string) {
    const medication = await this.findById(id);
    const {
      pharmacyId,
      branchId: staffBranchId,
      isStaffOrManager,
    } = await this.resolvePharmacyAndBranch(userId);

    if (medication.pharmacyId !== pharmacyId) {
      throw new ForbiddenException('You can only delete your own medications');
    }

    if (isStaffOrManager && medication.branchId !== staffBranchId) {
      throw new ForbiddenException(
        'You can only delete medications in your own branch',
      );
    }

    await this.prisma.medication.delete({
      where: { id },
    });

    return { message: 'Medication deleted successfully' };
  }

  private buildSearchWhere(dto: SearchMedicationsDto) {
    const where: any = {};

    // Filter by specific pharmacy if provided
    if (dto.pharmacyId) {
      where.pharmacyId = dto.pharmacyId;
    }

    // FIX: Add branch filtering support
    if (dto.branchId) {
      where.branchId = dto.branchId;
    }

    if (dto.query) {
      where.OR = [
        { name: { contains: dto.query, mode: 'insensitive' } },
        { chemicalName: { contains: dto.query, mode: 'insensitive' } },
        { category: { contains: dto.query, mode: 'insensitive' } },
      ];
    }

    if (dto.category) {
      where.category = { contains: dto.category, mode: 'insensitive' };
    }

    if (dto.requiresPrescription !== undefined) {
      where.requiresPrescription = dto.requiresPrescription;
    }

    // Only show medications from approved pharmacies and active branches
    where.pharmacy = {
      status: 'APPROVED',
    };

    where.branch = {
      isActive: true,
    };

    // Only show in-stock medications
    where.quantity = {
      gt: 0,
    };

    return where;
  }

  // Internal search (full rows; used by prescription matching). NOT for HTTP responses.
  async search(dto: SearchMedicationsDto) {
    const where = this.buildSearchWhere(dto);

    const medications = await this.prisma.medication.findMany({
      where,
      include: {
        pharmacy: {
          select: {
            id: true,
            name: true,
            address: true,
            phone: true,
            latitude: true,
            longitude: true,
          },
        },
        branch: {
          select: {
            id: true,
            name: true,
            address: true,
            latitude: true,
            longitude: true,
          },
        },
      },
      orderBy: { name: 'asc' },
      take: dto.limit || 100,
    });

    return medications;
  }

  /**
   * HTTP search (works without login). Explicit allow-list: no batch/expiry/supplier or
   * registry data. Anonymous callers get `inStock` only; any signed-in caller also gets the
   * exact `quantity` (the signed-in web app shows it and disables add-to-cart at 0).
   */
  async searchPublic(
    dto: SearchMedicationsDto,
    viewer?: { sub?: string } | null,
  ) {
    const where = this.buildSearchWhere(dto);
    const rows = await this.prisma.medication.findMany({
      where,
      select: PUBLIC_MEDICATION_SELECT,
      orderBy: { name: 'asc' },
      take: dto.limit || 100,
    });
    return rows.map((m) => toPublicMedication(m, !!viewer?.sub));
  }

  /**
   * HTTP detail by id. Anonymous / other callers: public view of an approved pharmacy's active
   * branch stock. The owning pharmacy, its branch manager/staff and super admins also get the
   * stock-management fields (quantity, threshold, batch, expiry) the inventory edit page needs.
   */
  async findDetailForViewer(
    id: string,
    viewer?: { sub?: string; role?: string } | null,
  ) {
    const row = await this.prisma.medication.findUnique({
      where: { id },
      select: MEDICATION_DETAIL_SELECT,
    });
    if (!row) throw new NotFoundException('Medication not found');

    if (await this.canManage(row, viewer)) {
      return row;
    }
    if (row.pharmacy?.status !== 'APPROVED' || row.branch?.isActive === false) {
      throw new NotFoundException('Medication not found');
    }
    return toPublicMedication(row, !!viewer?.sub);
  }

  private async canManage(
    row: { pharmacyId: string | null; branchId: string },
    viewer?: { sub?: string; role?: string } | null,
  ): Promise<boolean> {
    if (!viewer?.sub) return false;
    if (viewer.role === 'SUPER_ADMIN') return true;
    if (!MANAGING_ROLES.has(String(viewer.role))) return false;
    try {
      const ctx = await this.resolvePharmacyAndBranch(viewer.sub);
      if (row.pharmacyId !== ctx.pharmacyId) return false;
      return !ctx.isStaffOrManager || row.branchId === ctx.branchId;
    } catch {
      return false;
    }
  }

  // Get low stock medications for a pharmacy
  async getLowStock(userId: string) {
    const { pharmacyId, branchId } =
      await this.resolvePharmacyAndBranch(userId);

    // Use raw query to compare quantity against lowStockThreshold column
    let lowStockIds;
    if (branchId) {
      lowStockIds = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM medications
        WHERE "pharmacyId" = ${pharmacyId} AND "branchId" = ${branchId}
          AND quantity <= "lowStockThreshold"
          AND quantity > 0
      `;
    } else {
      lowStockIds = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM medications
        WHERE "pharmacyId" = ${pharmacyId}
          AND quantity <= "lowStockThreshold"
          AND quantity > 0
      `;
    }

    if (lowStockIds.length === 0) return [];

    return this.prisma.medication.findMany({
      where: {
        id: { in: lowStockIds.map((m) => m.id) },
      },
      include: {
        branch: {
          select: { name: true, address: true },
        },
      },
      orderBy: { quantity: 'asc' },
    });
  }

  // Get out of stock medications
  async getOutOfStock(userId: string) {
    const { pharmacyId, branchId } =
      await this.resolvePharmacyAndBranch(userId);

    const where: any = {
      pharmacyId,
      quantity: 0,
    };

    if (branchId) {
      where.branchId = branchId;
    }

    return this.prisma.medication.findMany({
      where,
      include: {
        branch: {
          select: { name: true, address: true },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  // Reduce stock with atomic operation + low-stock alerts
  async reduceStock(medicationId: string, quantity: number) {
    // First fetch medication details needed for notifications (read is safe here;
    // the actual stock deduction uses an atomic conditional update below).
    const medication = await this.prisma.medication.findUnique({
      where: { id: medicationId },
      include: {
        branch: { select: { name: true } },
        pharmacy: { select: { id: true, userId: true, name: true } },
      },
    });

    if (!medication) {
      throw new NotFoundException('Medication not found');
    }

    // Atomic conditional decrement: only succeeds if quantity is still sufficient.
    // This eliminates the read-then-write race condition where two concurrent
    // callers both pass the findUnique check but one then pushes quantity negative.
    const updateResult = await this.prisma.medication.updateMany({
      where: {
        id: medicationId,
        quantity: { gte: quantity },
      },
      data: {
        quantity: { decrement: quantity },
      },
    });

    if (updateResult.count === 0) {
      throw new ForbiddenException(
        `Insufficient stock for ${medication.name}. Stock may have been depleted by a concurrent request.`,
      );
    }

    // Re-fetch to get accurate post-update quantity for notification thresholds.
    const updated = await this.prisma.medication.findUnique({
      where: { id: medicationId },
    });

    // Send low-stock notification to pharmacy owner
    if (
      updated.quantity <= medication.lowStockThreshold &&
      updated.quantity > 0
    ) {
      try {
        await this.notificationsService.create({
          pharmacyId: medication.pharmacy.id,
          branchId: medication.branchId,
          type: 'LOW_STOCK',
          title: 'Low Stock Alert',
          message: `Warning: ${medication.name}${medication.chemicalName ? ` (${medication.chemicalName})` : ''} is running low. Only ${updated.quantity} left in ${medication.branch.name}.`,
        });
      } catch (error) {
        console.error('Failed to send low stock notification:', error);
      }
    }

    // Send out-of-stock notification
    if (updated.quantity === 0) {
      try {
        await this.notificationsService.create({
          pharmacyId: medication.pharmacy.id,
          branchId: medication.branchId,
          type: 'LOW_STOCK',
          title: 'Out of Stock Alert',
          message: `${medication.name}${medication.chemicalName ? ` (${medication.chemicalName})` : ''} is now OUT OF STOCK in ${medication.branch.name}. Please restock immediately.`,
        });
      } catch (error) {
        console.error('Failed to send out-of-stock notification:', error);
      }
    }

    return updated;
  }

  /**
   * Autocomplete for the medicine search box. Public: returns ONLY { text, kind, medicationId? }
   * (no prices, stock counts, pharmacies). Matching is Prisma `contains` (parameterised; Prisma
   * escapes LIKE wildcards), case-insensitive. Ranking: prefix, then word-prefix, then contains.
   */
  async suggest(
    rawQuery: unknown,
  ): Promise<{ suggestions: MedicineSuggestion[] }> {
    const q = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (q.length < SUGGEST_MIN_LEN || q.length > SUGGEST_MAX_LEN) {
      return { suggestions: [] };
    }

    const [stocked, registry] = await Promise.all([
      this.prisma.medication.findMany({
        where: {
          quantity: { gt: 0 },
          pharmacy: { status: 'APPROVED' },
          branch: { isActive: true },
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { chemicalName: { contains: q, mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true, chemicalName: true },
        orderBy: { name: 'asc' },
        take: SUGGEST_CANDIDATES,
      }),
      this.prisma.medicationRegistry.findMany({
        where: { genericName: { contains: q, mode: 'insensitive' } },
        select: { genericName: true },
        orderBy: { genericName: 'asc' },
        take: SUGGEST_CANDIDATES,
      }),
    ]);

    const candidates: MedicineSuggestion[] = [];
    for (const m of stocked) {
      if (m.name)
        candidates.push({ text: m.name, kind: 'medicine', medicationId: m.id });
      if (m.chemicalName)
        candidates.push({
          text: m.chemicalName,
          kind: 'medicine',
          medicationId: m.id,
        });
    }
    for (const r of registry) {
      if (r.genericName)
        candidates.push({ text: r.genericName, kind: 'registry' });
    }
    return { suggestions: rankSuggestions(candidates, q) };
  }

  // Search official FDA registry
  async searchRegistry(query: string) {
    if (!query || query.length < 2) {
      return [];
    }

    return this.prisma.medicationRegistry.findMany({
      where: {
        OR: [
          { brandName: { contains: query, mode: 'insensitive' } },
          { genericName: { contains: query, mode: 'insensitive' } },
          { registrationNumber: { contains: query, mode: 'insensitive' } },
        ],
      },
      take: 20,
    });
  }

  // Restore stock (called when order is cancelled)
  async restoreStock(medicationId: string, quantity: number) {
    return this.prisma.medication.update({
      where: { id: medicationId },
      data: {
        quantity: {
          increment: quantity,
        },
      },
    });
  }

  // Bulk create/upsert medications from CSV upload
  async bulkCreate(userId: string, dto: BulkCreateMedicationDto) {
    const {
      pharmacyId,
      branchId: staffBranchId,
      isStaffOrManager,
    } = await this.resolvePharmacyAndBranch(userId);

    const branch = await this.prisma.branch.findFirst({
      where: { id: dto.branchId, pharmacyId, isActive: true },
    });
    if (!branch) {
      throw new BadRequestException(
        'Invalid branch or branch does not belong to your pharmacy',
      );
    }
    if (isStaffOrManager && staffBranchId !== branch.id) {
      throw new ForbiddenException(
        'You can only create medications for your own branch',
      );
    }

    const created: string[] = [];
    const updated: string[] = [];
    const errors: { row: number; name: string; error: string }[] = [];

    for (let i = 0; i < dto.medications.length; i++) {
      const item = dto.medications[i];
      try {
        const existing = await this.prisma.medication.findFirst({
          where: {
            branchId: dto.branchId,
            OR: [
              { name: { equals: item.name, mode: 'insensitive' } },
              ...(item.chemicalName
                ? [
                    {
                      chemicalName: {
                        equals: item.chemicalName,
                        mode: Prisma.QueryMode.insensitive,
                      },
                    },
                  ]
                : []),
            ],
          },
        });

        if (existing) {
          await this.prisma.medication.update({
            where: { id: existing.id },
            data: {
              quantity: { increment: item.quantity },
              price: item.price ?? existing.price,
              category: item.category ?? existing.category,
              chemicalName: item.chemicalName ?? existing.chemicalName,
              description: item.description ?? existing.description,
              lowStockThreshold:
                item.lowStockThreshold ?? existing.lowStockThreshold,
              manufacturer: item.manufacturer ?? existing.manufacturer,
              batchNumber: item.batchNumber ?? existing.batchNumber,
              expiryDate: item.expiryDate
                ? new Date(item.expiryDate)
                : existing.expiryDate,
            },
          });
          updated.push(item.name);
        } else {
          await this.prisma.medication.create({
            data: {
              name: item.name,
              chemicalName: item.chemicalName,
              description: item.description,
              category: item.category,
              price: item.price,
              quantity: item.quantity,
              lowStockThreshold: item.lowStockThreshold ?? 10,
              requiresPrescription: item.requiresPrescription ?? false,
              pharmacyId,
              branchId: dto.branchId,
              manufacturer: item.manufacturer,
              batchNumber: item.batchNumber,
              expiryDate: item.expiryDate ? new Date(item.expiryDate) : null,
            },
          });
          created.push(item.name);
        }
      } catch (err) {
        errors.push({ row: i + 1, name: item.name, error: String(err) });
      }
    }

    return {
      created: created.length,
      updated: updated.length,
      errors,
    };
  }
}
