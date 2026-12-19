import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { isUUID } from 'class-validator';

/**
 * Shared helpers for the `Idempotency-Key` header (POST /orders, POST
 * /appointments/book, POST /scans). Each endpoint keeps its own claim table
 * (unique (userId, key)); the claim is inserted inside the endpoint's own
 * transaction so the unique index decides which of several parallel requests
 * wins.
 */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

export const IDEMPOTENCY_KEY_MISMATCH_MESSAGE =
  'Idempotency-Key was already used with a different request body';

/** undefined passes through (no key = old behaviour); anything else must be a UUID. */
export function parseIdempotencyKey(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isUUID(value)) {
    throw new BadRequestException('Idempotency-Key must be a UUID');
  }
  return value;
}

/** True when a Prisma P2002 is the (userId, key) unique constraint of `table`. */
export function isIdempotencyKeyConflict(e: any, table: string): boolean {
  if (e?.code !== 'P2002') return false;
  const t = e?.meta?.target;
  const s = Array.isArray(t) ? t.join(',') : String(t ?? '');
  return s.includes(table) || (s.includes('userId') && s.includes('key'));
}

export function isClaimExpired(createdAt: Date, now = Date.now()): boolean {
  return now - createdAt.getTime() > IDEMPOTENCY_WINDOW_MS;
}

/** Recursively sorts object keys and drops undefined so equal bodies serialise equally. */
export function normalizeForFingerprint(v: any): any {
  if (Array.isArray(v)) return v.map(normalizeForFingerprint);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .reduce((o: any, k) => ((o[k] = normalizeForFingerprint(v[k])), o), {});
  }
  return v;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function fingerprintBody(body: unknown): string {
  return sha256Hex(JSON.stringify(normalizeForFingerprint(body)));
}
