import { BadRequestException } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { getLegacyDocumentStorage, readLegacyValue } from './legacy-document-store';

/**
 * Storage references for uploaded documents.
 *
 * `POST /upload/*` writes the bytes to document storage and hands back an opaque reference
 * `evzdoc:v1:<signature>:<objectKey>`. Wherever the API used to accept a data URI in a document
 * field (prescription fileUrl, licence, leave attachment, diagnostic file...), it now also
 * accepts that reference: the database stores only the object key in `<column>StorageKey`.
 *
 * The signature binds the key to the uploading user, so a reference can only be attached by the
 * user who uploaded it (and cannot be forged). The key itself is provider-neutral:
 * `<purpose>/<yyyy>/<mm>/<uuid>.<ext>`; it never contains a file name or personal data.
 */
export const DOC_REF_PREFIX = 'evzdoc:v1:';
const KEY_RE = /^[a-z][a-z0-9-]{1,30}\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/;

export const UPLOAD_PURPOSES = ['prescription', 'license', 'diagnostic-result', 'lab-result'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

const EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/dicom': 'dcm',
  'application/x-evuze-opaque': 'bin',
};

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return `doc-ref-v1|${s}`;
}

function sign(userId: string, key: string): string {
  return createHmac('sha256', secret()).update(`${userId}\n${key}`).digest('base64url').slice(0, 43);
}

/** `purpose/yyyy/mm/<uuid>.<ext>` (UTC month). */
export function buildUploadKey(purpose: UploadPurpose, contentType: string, now = new Date()): string {
  const ext = EXT[contentType] ?? 'bin';
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${purpose}/${now.getUTCFullYear()}/${mm}/${randomUUID()}.${ext}`;
}

export function makeDocRef(userId: string, key: string): string {
  return `${DOC_REF_PREFIX}${sign(userId, key)}:${key}`;
}

export function isDocRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(DOC_REF_PREFIX);
}

/** Returns the object key when the reference was issued to this user, else throws 400. */
export function verifyDocRef(value: string, userId: string | undefined): string {
  const bad = () => new BadRequestException('Invalid document reference');
  if (!userId || !isDocRef(value)) throw bad();
  const rest = value.slice(DOC_REF_PREFIX.length);
  const i = rest.indexOf(':');
  if (i < 0) throw bad();
  const sig = rest.slice(0, i);
  const key = rest.slice(i + 1);
  if (!KEY_RE.test(key)) throw bad();
  const want = Buffer.from(sign(userId, key));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw bad();
  return key;
}

/** Store the validated bytes and return the key. */
export async function putUpload(
  purpose: UploadPurpose,
  body: Buffer,
  contentType: string,
): Promise<string> {
  const key = buildUploadKey(purpose, contentType);
  await getLegacyDocumentStorage().put(key, body, { contentType });
  return key;
}

/** True when uploads should go to storage (configured and not switched off). */
export function uploadStorageEnabled(): boolean {
  if (process.env.UPLOAD_STORAGE_DISABLED === '1') return false;
  return getLegacyDocumentStorage().isConfigured();
}

/**
 * For code that has to look inside the document (AI reading, licence parsing): turn a reference
 * back into the data URI it stands for. Anything else is returned unchanged.
 */
export async function materializeDocumentValue(
  value: string | undefined,
  userId: string | undefined,
): Promise<string | undefined> {
  if (!value || !isDocRef(value)) return value;
  const key = verifyDocRef(value, userId);
  const s = getLegacyDocumentStorage();
  if (!s.isConfigured()) throw new BadRequestException('Document storage is not available');
  try {
    return await readLegacyValue(key);
  } catch {
    throw new BadRequestException('The uploaded document could not be found');
  }
}
