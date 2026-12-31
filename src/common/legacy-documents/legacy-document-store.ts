import { Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DocumentStorage } from '../../verification/storage/document-storage';
import { R2DocumentStorage } from '../../verification/storage/r2-document-storage';
import { OPAQUE_CONTENT_TYPE } from './legacy-document-columns';

const logger = new Logger('LegacyDocuments');

let storage: DocumentStorage | null = null;

/** The storage the legacy-document read path uses. Defaults to R2 from the environment. */
export function getLegacyDocumentStorage(): DocumentStorage {
  if (!storage) storage = new R2DocumentStorage();
  return storage;
}

/** Test seam (and for a future provider): replace the storage. Pass null to reset. */
export function setLegacyDocumentStorage(s: DocumentStorage | null) {
  storage = s;
}

/** Provider-neutral key. No file names, no personal data; the random part makes it unguessable. */
export function buildLegacyKey(table: string, rowId: string, column: string): string {
  const safe = (v: string) => v.replace(/[^A-Za-z0-9_-]/g, '');
  return `legacy/${safe(table)}/${safe(rowId)}/${safe(column)}-${randomBytes(12).toString('hex')}`;
}

/** Decode a `data:<mime>;base64,<payload>` URI. Returns null for anything else. */
export function parseDataUri(value: string): { mime: string; bytes: Buffer } | null {
  const m = /^data:([^;,]*)(?:;[^;,]*)*;base64,/i.exec(value);
  if (!m) return null;
  const payload = value.slice(m[0].length);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return null;
  return { mime: m[1].toLowerCase(), bytes: Buffer.from(payload, 'base64') };
}

/**
 * Rebuild the exact value the column used to hold. Files come back as a data URI, opaque
 * (app-encrypted) envelopes as the original string, so callers see no change in shape.
 */
export async function readLegacyValue(key: string): Promise<string> {
  const { body, contentType } = await getLegacyDocumentStorage().get(key);
  if (contentType === OPAQUE_CONTENT_TYPE) return body.toString('utf8');
  return `data:${contentType};base64,${body.toString('base64')}`;
}

/** Best-effort removal of objects whose owner was erased. Never throws. */
export async function purgeLegacyObjects(keys: Array<string | null | undefined>): Promise<number> {
  const s = getLegacyDocumentStorage();
  if (!s.isConfigured()) return 0;
  let n = 0;
  for (const k of keys) {
    if (!k) continue;
    try {
      await s.delete(k);
      n++;
    } catch {
      logger.warn('legacy document object could not be deleted');
    }
  }
  return n;
}
