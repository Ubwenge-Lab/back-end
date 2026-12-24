/**
 * Pharmacy fields that are safe to show to any authenticated caller who legitimately
 * sees an order/cart/payment (patients, branch staff). The full row also holds the
 * owner's user id, licence and registration documents and review notes: never return
 * those through order, patient or payment responses.
 */
export const PUBLIC_PHARMACY_SELECT = {
  id: true,
  name: true,
  phone: true,
  address: true,
  latitude: true,
  longitude: true,
  logoUrl: true,
  operatingHours: true,
  isActive: true,
  isLocationVerified: true,
  status: true,
} as const;
