import { randomUUID } from 'crypto';

export const SCAN_MAX_BYTES = 8 * 1024 * 1024;
export const SCAN_URL_TTL_SECONDS = 300;

export type ScanMime =
  | 'application/pdf'
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp';

/**
 * Detect the real type from the first bytes. The client-supplied mimetype and
 * file name are never trusted. Returns null for anything not on the allow-list.
 */
export function detectScanMime(buf: Buffer): ScanMime | null {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  ) {
    return 'image/png';
  }
  if (
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/** Randomised key: never derived from the user's file name. */
export function buildScanKey(patientId: string): string {
  return `scans/${patientId}/${randomUUID()}`;
}
