import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { parseSchedule } from './prescription-schedule';
import { PrismaService } from '../prisma/prisma.service';
import { PatientsService } from '../patients/patients.service';
import { NotificationsService } from '../notifications/notifications.service';
import { haversineKm } from '../availability/availability.service';
import {
  isPrescriptionExpired,
  prescriptionExpiresAt,
} from './prescription-validity';
import type { Origin } from './prescription-origin';
import { CreatePrescriptionRequestDto } from './dto/create-prescription-request.dto';
import { reportSilentFailure } from '../observability/silent-failure';

class ScanAlreadyAttached extends Error {}

const REQUEST_SELECT = {
  id: true,
  status: true,
  rejectionReason: true,
  reviewedAt: true,
  createdAt: true,
  branchId: true,
  doctorId: true,
  diagnosis: true,
  refillsAllowed: true,
  refillsRemaining: true,
  doctor: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      user: { select: { firstName: true, lastName: true } },
    },
  },
  hospital: { select: { id: true, name: true } },
  scans: { where: { deletedAt: null }, select: { id: true } },
  prescriptionMedications: {
    select: {
      id: true,
      medicationName: true,
      dosage: true,
      frequency: true,
      duration: true,
      instructions: true,
      quantity: true,
      matchedMedicationId: true,
      available: true,
      dispenseStatus: true,
      isHospitalMed: true,
      pharmacyId: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  },
  order: { select: { id: true, orderNumber: true, status: true } },
} as const;

interface PrescriptionLineRow {
  id: string;
  medicationName: string;
  dosage: string | null;
  frequency: string | null;
  duration: string | null;
  instructions?: string | null;
  quantity: number;
  matchedMedicationId: string | null;
  available: boolean;
  dispenseStatus?: string;
  isHospitalMed?: boolean;
  pharmacyId?: string | null;
}

function doctorName(d: {
  firstName: string | null;
  lastName: string | null;
  user?: { firstName: string | null; lastName: string | null } | null;
}): string {
  const own = [d.firstName, d.lastName].filter(Boolean).join(' ').trim();
  if (own) return own;
  const acct = [d.user?.firstName, d.user?.lastName]
    .filter(Boolean)
    .join(' ')
    .trim();
  return acct || 'Your doctor';
}

/** Existing fields unchanged; adds instructions, dispenseStatus, isHospitalMed, pharmacyId. */
function presentLine(l: PrescriptionLineRow) {
  const parts = [
    l.dosage,
    l.frequency,
    l.duration ? `for ${l.duration}` : null,
  ].filter((p): p is string => !!p && p.trim().length > 0);
  return {
    id: l.id,
    medicationName: l.medicationName,
    dosage: l.dosage,
    frequency: l.frequency,
    duration: l.duration,
    quantity: l.quantity,
    matchedMedicationId: l.matchedMedicationId,
    available: l.available,
    // Doctor's own text when stored, else derived "<dosage>, <frequency>, for <duration>".
    instructions:
      l.instructions?.trim() || (parts.length ? parts.join(', ') : null),
    // Additive hint for on-device reminders: numbers only when the free text is clear, else null.
    schedule: parseSchedule(l.frequency, l.duration),
    dispenseStatus: l.dispenseStatus ?? 'PENDING',
    isHospitalMed: l.isHospitalMed ?? false,
    pharmacyId: l.pharmacyId ?? null,
  };
}

export interface StockCandidate {
  id: string;
  pharmacyId: string | null;
  branchId: string;
  quantity: number;
  branch: {
    isActive: boolean;
    branchStatus: string;
    latitude?: number | null;
    longitude?: number | null;
    pharmacy: { id: string; name: string; status: string } | null;
  } | null;
}

export interface Orderability {
  canOrder: boolean;
  suggestedPharmacy: {
    pharmacyId: string;
    branchId: string;
    name: string;
    /** only when the caller sent lat/lng; null when that branch has no coordinates */
    distanceKm?: number | null;
  } | null;
  /** line id -> orderable (at the prescription's branch, or at the suggested one) */
  orderableLineIds: Set<string>;
}

function compareDistance(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * Pure rule, no I/O.
 *
 * A line is orderable when the hospital did not dispense it (isHospitalMed
 * false, dispenseStatus PENDING), it has a matched medication whose branch is
 * active+APPROVED at an APPROVED pharmacy (and, when the line names a
 * pharmacyId, that pharmacy), and current stock covers the line quantity.
 * canOrder = APPROVED, no order yet, at least one orderable line.
 *
 * suggestedPharmacy (only for a branchless prescription): group the orderable
 * lines by (pharmacyId, branchId) of the matched stock and take the group
 * covering the MOST lines; ties break on the nearest branch when `origin` (the
 * caller's lat/lng, in memory only) is given (branches without coordinates
 * last), then pharmacyId then branchId ascending (plain string order), so the
 * answer never flips between calls. Order from it
 * with only the lines in that group (`orderable: true`).
 */
export function computeOrderability(
  rx: {
    status: string;
    branchId: string | null;
    order: unknown;
    prescriptionMedications: PrescriptionLineRow[];
    /** true once the validity window has passed (doctor prescriptions): nothing is orderable */
    expired?: boolean;
  },
  stock: Map<string, StockCandidate>,
  origin: Origin | null = null,
): Orderability {
  const none: Orderability = {
    canOrder: false,
    suggestedPharmacy: null,
    orderableLineIds: new Set(),
  };
  if (rx.status !== 'APPROVED' || rx.order || rx.expired) return none;

  const groups = new Map<
    string,
    {
      pharmacyId: string;
      branchId: string;
      name: string;
      lines: string[];
      distanceKm: number | null;
    }
  >();
  for (const l of rx.prescriptionMedications) {
    if (l.isHospitalMed || (l.dispenseStatus ?? 'PENDING') !== 'PENDING') {
      continue;
    }
    if (!l.matchedMedicationId) continue;
    const m = stock.get(l.matchedMedicationId);
    if (!m || !m.pharmacyId || !m.branch?.pharmacy) continue;
    if (l.pharmacyId && l.pharmacyId !== m.pharmacyId) continue;
    if (
      !m.branch.isActive ||
      m.branch.branchStatus !== 'APPROVED' ||
      m.branch.pharmacy.status !== 'APPROVED' ||
      m.branch.pharmacy.id !== m.pharmacyId
    ) {
      continue;
    }
    if (m.quantity < l.quantity) continue;
    if (rx.branchId && m.branchId !== rx.branchId) continue;
    const key = `${m.pharmacyId}|${m.branchId}`;
    const g = groups.get(key) ?? {
      pharmacyId: m.pharmacyId,
      branchId: m.branchId,
      name: m.branch.pharmacy.name,
      lines: [],
      distanceKm:
        origin && m.branch.latitude != null && m.branch.longitude != null
          ? haversineKm(
              origin.lat,
              origin.lng,
              m.branch.latitude,
              m.branch.longitude,
            )
          : null,
    };
    g.lines.push(l.id);
    groups.set(key, g);
  }
  if (groups.size === 0) return none;

  const ordered = [...groups.values()].sort(
    (a, b) =>
      b.lines.length - a.lines.length ||
      // with a position: nearest first; branches without coordinates last
      compareDistance(a.distanceKm, b.distanceKm) ||
      a.pharmacyId.localeCompare(b.pharmacyId) ||
      a.branchId.localeCompare(b.branchId),
  );
  if (rx.branchId) {
    return {
      canOrder: true,
      suggestedPharmacy: null,
      orderableLineIds: new Set(ordered.flatMap((g) => g.lines)),
    };
  }
  const best = ordered[0];
  return {
    canOrder: true,
    suggestedPharmacy: {
      pharmacyId: best.pharmacyId,
      branchId: best.branchId,
      name: best.name,
      ...(origin
        ? {
            distanceKm:
              best.distanceKm == null
                ? null
                : Math.round(best.distanceKm * 10) / 10,
          }
        : {}),
    },
    orderableLineIds: new Set(best.lines),
  };
}

/**
 * Patient side of the prescription-ordering flow: attach one of my scans to a
 * prescription request for a chosen branch, and see where each of my
 * prescriptions stands. Approval stays with the pharmacist
 * (POST /prescriptions/:id/confirm-transcription, PUT /prescriptions/:id/status).
 */
@Injectable()
export class PrescriptionRequestsService {
  private readonly logger = new Logger(PrescriptionRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly patients: PatientsService,
    private readonly notifications: NotificationsService,
  ) {}

  async create(userId: string, dto: CreatePrescriptionRequestDto) {
    const patient = await this.patients.findByUserId(userId);

    // Another patient's, deleted or unknown scan all look the same.
    const scan = await this.prisma.prescriptionScan.findFirst({
      where: { id: dto.scanId, patientId: patient.id, deletedAt: null },
      select: { id: true, prescriptionId: true },
    });
    if (!scan) throw new NotFoundException('Scan not found');
    if (scan.prescriptionId) {
      return this.replayOrConflict(
        patient.id,
        scan.prescriptionId,
        dto.branchId,
      );
    }

    const branch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      select: {
        id: true,
        name: true,
        managerId: true,
        isActive: true,
        branchStatus: true,
        pharmacy: { select: { status: true } },
      },
    });
    if (
      !branch ||
      !branch.isActive ||
      branch.branchStatus !== 'APPROVED' ||
      branch.pharmacy?.status !== 'APPROVED'
    ) {
      throw new NotFoundException(
        'Branch not found or not accepting prescriptions',
      );
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const rx = await tx.prescription.create({
          data: {
            patientId: patient.id,
            branchId: branch.id,
            notes: dto.notes?.trim() || null,
            status: 'PENDING',
            // No OCR/VLM: a pharmacist types the line items from the scan.
            aiProcessingStatus: null,
          },
          select: { id: true },
        });
        // The conditional update is the arbiter when two requests race on one scan.
        const linked = await tx.prescriptionScan.updateMany({
          where: { id: scan.id, prescriptionId: null, deletedAt: null },
          data: { prescriptionId: rx.id },
        });
        if (linked.count !== 1) throw new ScanAlreadyAttached();
        return rx;
      });
      // Only a newly created request notifies; replays return above/below.
      await this.notifyBranchStaff(branch);
      return this.getOne(patient.id, created.id);
    } catch (e) {
      if (!(e instanceof ScanAlreadyAttached)) throw e;
      const again = await this.prisma.prescriptionScan.findUnique({
        where: { id: scan.id },
        select: { prescriptionId: true },
      });
      if (!again?.prescriptionId) throw new NotFoundException('Scan not found');
      return this.replayOrConflict(
        patient.id,
        again.prescriptionId,
        dto.branchId,
      );
    }
  }

  /**
   * Tell the branch's pharmacists and its manager that a request is waiting.
   * Best effort: a notification failure never fails the patient's request.
   * Text carries no patient data (staff open the queue to see the request).
   */
  private async notifyBranchStaff(branch: {
    id: string;
    name: string;
    managerId: string | null;
  }) {
    try {
      const staff = await this.prisma.staff.findMany({
        where: {
          branchId: branch.id,
          status: 'ACTIVE',
          user: { role: 'PHARMACIST' },
        },
        select: { userId: true },
      });
      const userIds = new Set(staff.map((s) => s.userId));
      if (branch.managerId) userIds.add(branch.managerId);
      for (const userId of userIds) {
        await this.notifications.create({
          userId,
          type: 'PRESCRIPTION_REQUEST_RECEIVED',
          title: 'New prescription request',
          message: `A new prescription request is waiting for review at ${branch.name}.`,
        });
      }
    } catch (err) {
      this.logger.warn(
        `Failed to notify branch staff of prescription request: ${(err as Error).message}`,
      );
      reportSilentFailure('notification', 'prescription-request', err);
    }
  }

  async listMine(
    userId: string,
    status?: string,
    origin: Origin | null = null,
  ) {
    if (status && !['PENDING', 'APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException(
        'status must be PENDING, APPROVED or REJECTED',
      );
    }
    const patient = await this.patients.findByUserId(userId);
    const rows = await this.prisma.prescription.findMany({
      where: {
        patientId: patient.id,
        ...(status
          ? { status: status as 'PENDING' | 'APPROVED' | 'REJECTED' }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: REQUEST_SELECT,
    });
    return this.present(rows, origin);
  }

  /**
   * One of my prescriptions. Owner only: someone else's id, an unknown id and a
   * malformed id all answer the same 404 (never 403). Doctor-issued ids are
   * `EVUZE-PRESC-<year>-<n>`, not UUIDs, so the id is only charset/length checked.
   */
  async getMine(userId: string, id: string, origin: Origin | null = null) {
    const patient = await this.patients.findByUserId(userId);
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) {
      throw new NotFoundException('Prescription not found');
    }
    return this.getOne(patient.id, id, origin);
  }

  private async getOne(
    patientId: string,
    id: string,
    origin: Origin | null = null,
  ) {
    const row = await this.prisma.prescription.findFirst({
      where: { id, patientId },
      select: REQUEST_SELECT,
    });
    if (!row) throw new NotFoundException('Prescription not found');
    return (await this.present([row], origin))[0];
  }

  /** Same scan + same branch answers with the existing request; anything else is a 409. */
  private async replayOrConflict(
    patientId: string,
    prescriptionId: string,
    branchId: string,
  ) {
    const row = await this.prisma.prescription.findFirst({
      where: { id: prescriptionId, patientId },
      select: REQUEST_SELECT,
    });
    if (row && row.branchId === branchId && row.status !== 'REJECTED') {
      return (await this.present([row]))[0];
    }
    throw new ConflictException(
      'This scan is already attached to a prescription. Upload a new scan to send another request.',
    );
  }

  private async present(
    rows: Array<{
      id: string;
      status: string;
      rejectionReason: string | null;
      reviewedAt: Date | null;
      createdAt: Date;
      branchId: string | null;
      doctorId?: string | null;
      diagnosis?: string | null;
      refillsAllowed?: number;
      refillsRemaining?: number;
      doctor?: {
        id: string;
        firstName: string | null;
        lastName: string | null;
        user?: { firstName: string | null; lastName: string | null } | null;
      } | null;
      hospital?: { id: string; name: string } | null;
      scans: { id: string }[];
      prescriptionMedications: PrescriptionLineRow[];
      order: { id: string; orderNumber: string | null; status: string } | null;
    }>,
    origin: Origin | null = null,
  ) {
    const ids = [
      ...new Set(rows.map((r) => r.branchId).filter(Boolean)),
    ] as string[];
    const branches = ids.length
      ? await this.prisma.branch.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            name: true,
            address: true,
            pharmacyId: true,
            pharmacy: { select: { name: true } },
          },
        })
      : [];
    const byId = new Map(branches.map((b) => [b.id, b]));
    const medIds = [
      ...new Set(
        rows
          .filter((r) => r.status === 'APPROVED' && !r.order)
          .flatMap((r) => r.prescriptionMedications)
          .filter((l) => !l.isHospitalMed && l.matchedMedicationId)
          .map((l) => l.matchedMedicationId as string),
      ),
    ];
    const meds = medIds.length
      ? await this.prisma.medication.findMany({
          where: { id: { in: medIds } },
          select: {
            id: true,
            pharmacyId: true,
            branchId: true,
            quantity: true,
            branch: {
              select: {
                latitude: true,
                longitude: true,
                isActive: true,
                branchStatus: true,
                pharmacy: { select: { id: true, name: true, status: true } },
              },
            },
          },
        })
      : [];
    const stock = new Map<string, StockCandidate>(
      meds.map((m) => [m.id, m as StockCandidate]),
    );
    const now = new Date();
    return rows.map((r) => {
      const isDoctor = !!r.doctorId;
      // Only unused, approved doctor prescriptions can be "expired"; the
      // status itself stays APPROVED.
      const expired =
        isDoctor &&
        r.status === 'APPROVED' &&
        !r.order &&
        isPrescriptionExpired(r.createdAt, now);
      const ord = computeOrderability({ ...r, expired }, stock, origin);
      const b = r.branchId ? byId.get(r.branchId) : undefined;
      return {
        id: r.id,
        status: r.status,
        rejectionReason: r.rejectionReason,
        reviewedAt: r.reviewedAt,
        createdAt: r.createdAt,
        branch: b
          ? {
              id: b.id,
              name: b.name,
              address: b.address,
              pharmacyId: b.pharmacyId,
              pharmacyName: b.pharmacy?.name ?? null,
            }
          : null,
        scanIds: r.scans.map((s) => s.id),
        items: r.prescriptionMedications.map((l) => ({
          ...presentLine(l),
          orderable: ord.orderableLineIds.has(l.id),
        })),
        // Additive (doctor-issued prescriptions). The diagnosis is the patient's
        // own record: these routes are patient-only and owner-scoped.
        source: isDoctor ? 'DOCTOR' : 'SCAN',
        doctor: r.doctor
          ? { id: r.doctor.id, name: doctorName(r.doctor) }
          : null,
        hospital: r.hospital
          ? { id: r.hospital.id, name: r.hospital.name }
          : null,
        diagnosis: r.diagnosis ?? null,
        refillsAllowed: isDoctor ? (r.refillsAllowed ?? null) : null,
        refillsRemaining: isDoctor ? (r.refillsRemaining ?? null) : null,
        // Doctor prescriptions: issue date + PRESCRIPTION_VALIDITY_DAYS (default 7).
        // Scans: null (no expiry rule).
        expiresAt: isDoctor ? prescriptionExpiresAt(r.createdAt) : null,
        expired,
        order: r.order,
        // Ready for POST /orders: approved, no order yet and at least one line
        // orderable at an approved pharmacy (hospital-dispensed lines never count).
        canOrder: ord.canOrder,
        // Branchless (doctor) prescriptions only: where to order, see computeOrderability.
        suggestedPharmacy: ord.suggestedPharmacy,
      };
    });
  }
}
