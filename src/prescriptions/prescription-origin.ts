import { BadRequestException } from '@nestjs/common';

export interface Origin {
  lat: number;
  lng: number;
}

/**
 * Optional `lat`/`lng` query params of GET /prescription-requests[/:id].
 * PRIVACY: the position is used in memory for one ranking and is never
 * stored, cached or logged. Error messages never echo the values.
 */
export function parseOrigin(lat?: unknown, lng?: unknown): Origin | null {
  if (lat === undefined && lng === undefined) return null;
  if (lat === undefined || lng === undefined) {
    throw new BadRequestException('lat and lng must be sent together');
  }
  const parse = (v: unknown, max: number, name: string): number => {
    if (typeof v !== 'string' || !/^-?\d{1,3}(\.\d{1,10})?$/.test(v.trim())) {
      throw new BadRequestException(`${name} must be a decimal number`);
    }
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) > max) {
      throw new BadRequestException(
        `${name} must be between -${max} and ${max}`,
      );
    }
    return n;
  };
  return { lat: parse(lat, 90, 'lat'), lng: parse(lng, 180, 'lng') };
}
