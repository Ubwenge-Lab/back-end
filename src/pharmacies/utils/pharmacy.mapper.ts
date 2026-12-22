import { getDistrict } from '../../triangulation/triangulation.helpers';
import { PharmacyLocationDto } from '../dto/pharmacy_location.dto';

export function toPharmacyLocationDto(
  pharmacy: any,
  distanceKm?: number,
): PharmacyLocationDto {
  return {
    id: pharmacy.id,
    locationType: pharmacy.locationType,
    pharmacyId: pharmacy.pharmacyId,
    branchId: pharmacy.branchId,
    name: pharmacy.name,
    address: pharmacy.address,
    phone: pharmacy.phone,
    latitude: pharmacy.latitude,
    longitude: pharmacy.longitude,
    region: mapRegion(pharmacy),
    status: getPharmacyStatus(pharmacy.hours),
    hours: pharmacy.hours,
    isActive: pharmacy.isActive,
    rating: pharmacy.rating,
    distance: distanceKm,
    medications: pharmacy.medications,
  };
}
function mapRegion(pharmacy: any): string {
  if (pharmacy.region) return String(pharmacy.region);
  if (pharmacy.latitude && pharmacy.longitude) {
    return getDistrict(pharmacy.latitude, pharmacy.longitude, pharmacy.address);
  }
  return 'Unknown';
}
/** Rwanda (Africa/Kigali) is UTC+2 all year: no daylight saving time. */
const KIGALI_UTC_OFFSET_MINUTES = 120;
const MINUTES_PER_DAY = 24 * 60;

/**
 * Minutes since local midnight in Africa/Kigali. Plain arithmetic instead of
 * `toLocaleString({ timeZone })`, which builds a new Intl formatter on every call
 * and made this function ~35% of all CPU on the map endpoints (one call per branch).
 */
export function kigaliMinutesOfDay(now: Date = new Date()): number {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return (utcMinutes + KIGALI_UTC_OFFSET_MINUTES) % MINUTES_PER_DAY;
}

export function getPharmacyStatus(
  hours: string,
  now: Date = new Date(),
): 'OPEN' | 'CLOSED' {
  if (!hours) return 'CLOSED';

  const [openTimeStr, closedTimeStr] = hours.split('-');
  if (!openTimeStr || !closedTimeStr) return 'CLOSED';

  const currentTotalMinutes = kigaliMinutesOfDay(now);

  const [openHour, openMin] = openTimeStr.split(':').map(Number);
  const openTotalMinutes = openHour * 60 + openMin;

  const [closeHour, closeMin] = closedTimeStr.split(':').map(Number);
  const closeTotalMinutes = closeHour * 60 + closeMin;

  if (openTotalMinutes < closeTotalMinutes) {
    if (
      openTotalMinutes <= currentTotalMinutes &&
      currentTotalMinutes <= closeTotalMinutes
    ) {
      return 'OPEN';
    }
  } else {
    if (
      currentTotalMinutes >= openTotalMinutes ||
      currentTotalMinutes <= closeTotalMinutes
    ) {
      return 'OPEN';
    }
  }
  return 'CLOSED';
}
