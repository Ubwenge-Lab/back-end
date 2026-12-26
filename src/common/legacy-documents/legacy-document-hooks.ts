import { Logger } from '@nestjs/common';
import { LEGACY_FIELD_NAMES, keyColumnFor } from './legacy-document-columns';
import { getLegacyDocumentStorage, readLegacyValue } from './legacy-document-store';
import { isDocRef, verifyDocRef } from './document-ref';
import { correlationStorage } from '../../logger/correlation.storage';

const logger = new Logger('LegacyDocuments');
const WRITE_OPS = new Set(['update', 'updateMany', 'upsert']);
const REF_OPS = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'upsert']);
const CONCURRENCY = 4;

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !(v instanceof Date) && !Buffer.isBuffer(v);
}

/**
 * Query args: wherever a legacy column is selected, also select its storage key so the result
 * can be hydrated. `include` (no select) already returns every scalar, keys included.
 */
export function addKeySelects(node: unknown): void {
  if (!isObj(node)) return;
  for (const holder of ['select', 'include'] as const) {
    const sel = node[holder];
    if (!isObj(sel)) continue;
    for (const [k, v] of Object.entries(sel)) {
      if (holder === 'select' && LEGACY_FIELD_NAMES.has(k) && v === true) {
        sel[keyColumnFor(k)] = true;
      } else if (isObj(v)) {
        addKeySelects(v);
      }
    }
  }
}

/**
 * A document field that carries an upload reference (`evzdoc:v1:...`, see document-ref.ts) is
 * stored as the object key only: the key column is set and the legacy column left empty. The
 * reference must have been issued to the user making this request (400 otherwise). Runs before
 * clearStaleKeys, which then leaves the key we just set alone.
 */
export function resolveDocumentRefs(operation: string, args: any): void {
  if (!REF_OPS.has(operation) || !isObj(args)) return;
  const userId = correlationStorage.getStore()?.userId;
  const fix = (data: unknown) => {
    if (Array.isArray(data)) return data.forEach(fix);
    if (!isObj(data)) return;
    for (const name of LEGACY_FIELD_NAMES) {
      const v = data[name];
      if (!isDocRef(v)) continue;
      data[keyColumnFor(name)] = verifyDocRef(v, userId);
      data[name] = null;
    }
  };
  if (operation === 'upsert') {
    fix(args.create);
    fix(args.update);
  } else {
    fix(args.data);
  }
}

/**
 * Writing a new value into a legacy column makes any stored object stale: clear its key so the
 * new value is what reads see (the old object is left for the clean-up job).
 */
export function clearStaleKeys(operation: string, args: any): void {
  if (!WRITE_OPS.has(operation) || !isObj(args)) return;
  const targets = operation === 'upsert' ? [args.update] : [args.data];
  for (const data of targets) {
    if (!isObj(data)) continue;
    for (const name of LEGACY_FIELD_NAMES) {
      const kc = keyColumnFor(name);
      if (data[name] !== undefined && data[kc] === undefined) data[kc] = null;
    }
  }
}

/** Fill legacy fields from storage wherever a row carries a storage key; always strip the keys. */
export async function hydrateLegacyDocuments(result: unknown): Promise<void> {
  const jobs: Array<{ obj: Record<string, any>; name: string; key: string }> = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isObj(node)) return;
    for (const name of LEGACY_FIELD_NAMES) {
      const kc = keyColumnFor(name);
      if (!(kc in node)) continue;
      const key = node[kc];
      delete node[kc];
      if (typeof key === 'string' && key) jobs.push({ obj: node, name, key });
    }
    for (const v of Object.values(node)) if (typeof v === 'object' && v !== null) walk(v);
  };
  walk(result);
  if (jobs.length === 0) return;

  const storage = getLegacyDocumentStorage();
  if (!storage.isConfigured()) {
    // Legacy value (if still present) is returned unchanged; a finalized row stays empty.
    if (jobs.some((j) => !j.obj[j.name])) logger.warn('document storage is not configured; migrated documents cannot be read');
    return;
  }
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      try {
        j.obj[j.name] = await readLegacyValue(j.key);
      } catch {
        // Keep whatever the row still holds (legacy value) rather than failing the whole request.
        logger.warn('a stored document could not be read');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));
}
