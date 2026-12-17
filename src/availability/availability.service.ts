import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Availability — "which pharmacy near me has this, at what price, how far".
 *
 * The old search could only be filtered by pharmacy or branch, which presumes
 * the patient already knows where to look. This joins stock to geography so the
 * answer is ranked by distance and cost, not by which pharmacy was guessed.
 *
 * Only APPROVED pharmacies and APPROVED, active branches are considered. A row
 * exists only if quantity > 0 — an out-of-stock row is worse than no row.
 */

// Orders currently bill a flat 2,000 RWF delivery fee (orders.service.ts).
// The quote must match what is charged, so pricing stays flat until the order
// path moves to distance-based pricing. Distance is still used for the ETA.
const DELIVERY_FLAT_FEE = 2000; // RWF — mirrors OrdersService
const DELIVERY_MAX_KM = 15;
const DELIVERY_BASE_MINUTES = 20;
const DELIVERY_MINUTES_PER_KM = 5;

export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function toPublicRow<
  T extends { quantity: number; expiryDate?: unknown },
>(row: T) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { quantity, expiryDate, ...rest } = row;
  return { ...rest, inStock: quantity > 0 };
}

@Injectable()
export class AvailabilityService {
  constructor(private prisma: PrismaService) {}

  async findNearby(dto: {
    q: string;
    lat: number;
    lng: number;
    radius?: number;
    limit?: number;
  }) {
    const radius = dto.radius ?? 5;
    const limit = dto.limit ?? 20;
    const term = dto.q.trim();

    const rows = await this.prisma.medication.findMany({
      where: {
        quantity: { gt: 0 },
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { chemicalName: { contains: term, mode: 'insensitive' } },
        ],
        branch: {
          isActive: true,
          branchStatus: 'APPROVED',
          latitude: { not: null },
          longitude: { not: null },
          pharmacy: { status: 'APPROVED' },
        },
      },
      select: {
        id: true,
        name: true,
        chemicalName: true,
        price: true,
        quantity: true,
        requiresPrescription: true,
        expiryDate: true,
        branchId: true,
        branch: {
          select: {
            name: true,
            address: true,
            latitude: true,
            longitude: true,
            phone: true,
            pharmacy: { select: { id: true, name: true } },
          },
        },
      },
      take: 400,
    });

    const scored = rows
      .filter(
        (row) => row.branch?.latitude != null && row.branch?.longitude != null,
      )
      .map((row) => {
        const distanceKm = haversineKm(
          dto.lat,
          dto.lng,
          row.branch!.latitude as number,
          row.branch!.longitude as number,
        );
        return {
          medicationId: row.id,
          name: row.name,
          chemicalName: row.chemicalName,
          price: row.price,
          quantity: row.quantity,
          requiresPrescription: row.requiresPrescription,
          expiryDate: row.expiryDate,
          pharmacyId: row.branch!.pharmacy?.id ?? null,
          pharmacyName: row.branch!.pharmacy?.name ?? 'Pharmacy',
          branchId: row.branchId,
          branchName: row.branch!.name,
          address: row.branch!.address,
          phone: row.branch!.phone,
          distanceKm: Math.round(distanceKm * 10) / 10,
          deliveryEligible: distanceKm <= DELIVERY_MAX_KM,
        };
      });

    // One row per branch + product name: batches of the same medicine on the
    // same shelf are not a choice the patient can make.
    const deduped = new Map<string, (typeof scored)[number]>();
    for (const row of scored) {
      const key = `${row.branchId}:${row.name.toLowerCase()}`;
      const existing = deduped.get(key);
      if (!existing) {
        deduped.set(key, row);
        continue;
      }
      deduped.set(key, {
        ...existing,
        quantity: existing.quantity + row.quantity,
        price: Math.min(existing.price, row.price),
        expiryDate:
          existing.expiryDate && row.expiryDate
            ? new Date(existing.expiryDate) < new Date(row.expiryDate)
              ? existing.expiryDate
              : row.expiryDate
            : (existing.expiryDate ?? row.expiryDate),
      });
    }

    const all = Array.from(deduped.values()).sort(
      (a, b) => a.distanceKm - b.distanceKm || a.price - b.price,
    );
    const within = all.filter((row) => row.distanceKm <= radius);

    return {
      query: term,
      origin: { lat: dto.lat, lng: dto.lng, radiusKm: radius },
      count: within.length,
      results: within.slice(0, limit),
      // If nothing is close, the nearest few still help: the patient may decide
      // a 6km trip is worth it rather than see an empty screen.
      nearestOutsideRadius: within.length === 0 ? all.slice(0, 5) : [],
    };
  }

  /**
   * Guest view of findNearby. Business-public facts only (name, address, phone,
   * price, distance). Exact stock counts and expiry dates are NOT exposed to
   * anonymous callers (competitor scraping); they only learn "in stock".
   */
  async findNearbyPublic(dto: {
    q: string;
    lat: number;
    lng: number;
    radius?: number;
    limit?: number;
  }) {
    const full = await this.findNearby({
      ...dto,
      radius: Math.min(dto.radius ?? 5, 20),
      limit: Math.min(dto.limit ?? 10, 20),
    });
    return {
      query: full.query,
      origin: full.origin,
      count: full.count,
      results: full.results.map(toPublicRow),
      nearestOutsideRadius: full.nearestOutsideRadius.map(toPublicRow),
    };
  }

  async deliveryQuote(dto: { branchId: string; lat: number; lng: number }) {
    const branch = await this.prisma.branch.findUnique({
      where: { id: dto.branchId },
      select: {
        id: true,
        name: true,
        latitude: true,
        longitude: true,
        isActive: true,
        branchStatus: true,
        pharmacy: { select: { name: true, status: true } },
      },
    });

    if (!branch || branch.latitude == null || branch.longitude == null) {
      return {
        deliverable: false,
        reason:
          'This branch has no location on file, so delivery cannot be quoted.',
      };
    }
    if (
      !branch.isActive ||
      branch.branchStatus !== 'APPROVED' ||
      branch.pharmacy?.status !== 'APPROVED'
    ) {
      return {
        deliverable: false,
        reason: 'This branch is not currently taking orders.',
      };
    }

    const distanceKm =
      Math.round(
        haversineKm(dto.lat, dto.lng, branch.latitude, branch.longitude) * 10,
      ) / 10;
    if (distanceKm > DELIVERY_MAX_KM) {
      return {
        deliverable: false,
        distanceKm,
        reason: `Outside the ${DELIVERY_MAX_KM} km delivery area for ${branch.name}.`,
      };
    }

    const fee = DELIVERY_FLAT_FEE;
    const etaMinutes = Math.round(
      DELIVERY_BASE_MINUTES + distanceKm * DELIVERY_MINUTES_PER_KM,
    );

    return {
      deliverable: true,
      branchId: branch.id,
      branchName: branch.name,
      pharmacyName: branch.pharmacy?.name ?? null,
      distanceKm,
      fee,
      currency: 'RWF',
      etaMinutes,
      // Stated so the UI never presents this as a promise.
      basis:
        'flat MVP delivery fee, matching what the order charges; ETA is estimated from straight-line distance',
    };
  }

  /**
   * Location is only persisted when the caller explicitly consents.
   * Search itself does not write it — see the removal in TriangulationService.
   */
  async storeLocation(
    userId: string,
    dto: { lat: number; lng: number; consent?: boolean },
  ) {
    if (dto.consent !== true) {
      return {
        stored: false,
        reason:
          'Location was not saved: consent was not given for this request.',
      };
    }

    const patient = await this.prisma.patient.findFirst({
      where: { userId },
      select: { id: true },
    });
    if (!patient)
      return { stored: false, reason: 'No patient profile for this account.' };

    await this.prisma.patient.update({
      where: { id: patient.id },
      data: { lastLat: dto.lat, lastLng: dto.lng },
    });

    return {
      stored: true,
      lat: dto.lat,
      lng: dto.lng,
      note: 'Saved as your last known location. Cleared when you update it or ask support to remove it.',
    };
  }
}
