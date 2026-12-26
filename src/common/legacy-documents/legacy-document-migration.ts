import { createHash, randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { DocumentStorage } from '../../verification/storage/document-storage';
import { sniffFileType } from '../file-sniff';
import {
  LEGACY_DOCUMENT_COLUMNS,
  LegacyDocColumn,
  OPAQUE_CONTENT_TYPE,
  keyColumnFor,
} from './legacy-document-columns';
import { buildLegacyKey, parseDataUri } from './legacy-document-store';

/**
 * Moves legacy base64 documents out of the database. Idempotent and resumable: only rows whose
 * key is still empty are picked up, and a key is written only after the object was read back and
 * its SHA-256 matched. The legacy value is never touched here; `finalize` (a separate, explicit
 * run) re-verifies the object and only then clears the column. Document content is never printed.
 *
 * Identifiers come from the fixed registry, never from input, so the raw SQL below cannot be
 * steered by data.
 */
export interface MigrationOptions {
  prisma: PrismaClient;
  storage: DocumentStorage;
  /** false = report only (default for the CLI). */
  apply: boolean;
  /** false = copy to storage (fill keys); true = verify and clear the legacy column. */
  finalize: boolean;
  batchSize: number;
  /** Stop after this many processed rows (per run, across columns). */
  limit?: number;
  /** Restrict to "Model.column" entries. */
  only?: string[];
  log: (line: string) => void;
}

export interface ColumnReport {
  target: string;
  candidates: number;
  approxBytes: number;
  migrated: number;
  skipped: Record<string, number>;
  failed: Array<{ id: string; reason: string }>;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');
const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
const label = (c: LegacyDocColumn) => `${c.model}.${c.column}`;

/** Decide what to store for one legacy value. */
export function planValue(
  value: string,
  col: LegacyDocColumn,
): { body: Buffer; contentType: string } | { reason: string } {
  const uri = parseDataUri(value);
  if (uri) {
    const sniffed = sniffFileType(uri.bytes, { allowDicom: col.kind === 'mixed' });
    if (!sniffed) return { reason: 'unrecognised_file_type' };
    return { body: uri.bytes, contentType: sniffed };
  }
  if (col.kind === 'mixed' && /^[0-9a-f]+:[0-9a-f]+$/i.test(value)) {
    return { body: Buffer.from(value, 'utf8'), contentType: OPAQUE_CONTENT_TYPE };
  }
  return { reason: 'not_a_data_uri' };
}

export interface ColumnState {
  target: string;
  /** Legacy value present, no storage key yet: still to copy. */
  legacyOnly: number;
  /** Key present, legacy value cleared: fully migrated. */
  storageOnly: number;
  /** Key and legacy value both present: copied, not finalized yet. */
  both: number;
  /** Rows with neither (no document). */
  neither: number;
}

/** The SQL that counts a column's states. Identifiers come from the fixed registry only. */
export function stateSql(col: LegacyDocColumn): string {
  const c = q(col.column);
  const k = q(keyColumnFor(col.column));
  const has = `(${c} IS NOT NULL AND ${c} <> '')`;
  return (
    `SELECT count(*) FILTER (WHERE ${has} AND ${k} IS NULL) AS legacy_only, ` +
    `count(*) FILTER (WHERE NOT ${has} AND ${k} IS NOT NULL) AS storage_only, ` +
    `count(*) FILTER (WHERE ${has} AND ${k} IS NOT NULL) AS both_present, ` +
    `count(*) FILTER (WHERE NOT ${has} AND ${k} IS NULL) AS neither FROM ${q(col.table)}`
  );
}

export function selectColumns(only?: string[]): LegacyDocColumn[] {
  const known = LEGACY_DOCUMENT_COLUMNS.map(label);
  const unknown = (only ?? []).filter((x) => !known.includes(x));
  if (unknown.length > 0) throw new Error(`unknown --only target(s): ${unknown.join(', ')}`);
  return LEGACY_DOCUMENT_COLUMNS.filter((c) => !only?.length || only.includes(label(c)));
}

/** Read-only: per column, how many rows are legacy only / storage only / both / empty. */
export async function reportState(prisma: PrismaClient, only?: string[]): Promise<ColumnState[]> {
  const out: ColumnState[] = [];
  for (const col of selectColumns(only)) {
    const r = await prisma.$queryRawUnsafe<
      { legacy_only: bigint; storage_only: bigint; both_present: bigint; neither: bigint }[]
    >(stateSql(col));
    out.push({
      target: label(col),
      legacyOnly: Number(r[0]?.legacy_only ?? 0),
      storageOnly: Number(r[0]?.storage_only ?? 0),
      both: Number(r[0]?.both_present ?? 0),
      neither: Number(r[0]?.neither ?? 0),
    });
  }
  return out;
}

/** Every `<column>StorageKey` must exist (the additive migration must be deployed). */
export async function missingKeyColumns(prisma: PrismaClient): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name LIKE '%StorageKey'`,
  );
  const have = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  return LEGACY_DOCUMENT_COLUMNS.filter((c) => !have.has(`${c.table}.${keyColumnFor(c.column)}`)).map(
    (c) => `${c.table}.${keyColumnFor(c.column)}`,
  );
}

/** Write, read back and delete one tiny object: proves credentials and bucket before any row is touched. */
export async function storageProbe(storage: DocumentStorage): Promise<void> {
  const key = `legacy/_probe/${randomBytes(8).toString('hex')}`;
  const body = Buffer.from('%PDF-1.4 probe');
  await storage.put(key, body, { contentType: 'application/pdf' });
  try {
    const back = await storage.get(key);
    if (sha256(back.body) !== sha256(body)) throw new Error('probe_mismatch');
  } finally {
    await storage.delete(key).catch(() => undefined);
  }
}

export async function runMigration(o: MigrationOptions): Promise<ColumnReport[]> {
  const reports: ColumnReport[] = [];
  let remaining = o.limit ?? Number.POSITIVE_INFINITY;
  const cols = selectColumns(o.only);
  if (o.apply && !o.storage.isConfigured()) throw new Error('document storage is not configured');

  for (const col of cols) {
    const t = q(col.table);
    const c = q(col.column);
    const k = q(keyColumnFor(col.column));
    const report: ColumnReport = {
      target: label(col),
      candidates: 0,
      approxBytes: 0,
      migrated: 0,
      skipped: {},
      failed: [],
    };
    reports.push(report);

    const where = o.finalize
      ? `${k} IS NOT NULL AND ${c} IS NOT NULL`
      : `${k} IS NULL AND ${c} IS NOT NULL AND ${c} <> ''`;
    const stats = await o.prisma.$queryRawUnsafe<{ n: bigint; bytes: bigint | null }[]>(
      `SELECT count(*) AS n, sum(length(${c})) AS bytes FROM ${t} WHERE ${where}`,
    );
    report.candidates = Number(stats[0]?.n ?? 0);
    report.approxBytes = Number(stats[0]?.bytes ?? 0);
    if (!o.apply) {
      o.log(`${report.target}: ${report.candidates} candidate row(s), ~${Math.round(report.approxBytes / 1024)} KB`);
      continue;
    }

    let after = '';
    while (remaining > 0) {
      const ids = await o.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM ${t} WHERE ${where} AND id > $1 ORDER BY id LIMIT ${Math.max(1, Math.floor(o.batchSize))}`,
        after,
      );
      if (ids.length === 0) break;
      for (const { id } of ids) {
        after = id;
        if (remaining-- <= 0) break;
        try {
          await (o.finalize ? finalizeRow(o, col, id, report) : copyRow(o, col, id, report));
        } catch (e) {
          report.failed.push({ id, reason: (e as Error).name || 'error' });
        }
      }
    }
    o.log(
      `${report.target}: ${o.finalize ? 'cleared' : 'copied'} ${report.migrated}, skipped ${JSON.stringify(report.skipped)}, failed ${report.failed.length}`,
    );
  }
  return reports;
}

async function readValue(o: MigrationOptions, col: LegacyDocColumn, id: string): Promise<{ value: string; key: string | null } | null> {
  const rows = await o.prisma.$queryRawUnsafe<{ v: string | null; k: string | null }[]>(
    `SELECT ${q(col.column)} AS v, ${q(keyColumnFor(col.column))} AS k FROM ${q(col.table)} WHERE id = $1`,
    id,
  );
  const r = rows[0];
  return r && r.v ? { value: r.v, key: r.k } : null;
}

async function copyRow(o: MigrationOptions, col: LegacyDocColumn, id: string, report: ColumnReport) {
  const row = await readValue(o, col, id);
  if (!row || row.key) return; // gone or already done by a parallel run
  const plan = planValue(row.value, col);
  if ('reason' in plan) {
    report.skipped[plan.reason] = (report.skipped[plan.reason] ?? 0) + 1;
    return;
  }
  const key = buildLegacyKey(col.table, id, col.column);
  await o.storage.put(key, plan.body, { contentType: plan.contentType });
  const back = await o.storage.get(key);
  if (sha256(back.body) !== sha256(plan.body) || back.contentType !== plan.contentType) {
    await o.storage.delete(key).catch(() => undefined);
    report.failed.push({ id, reason: 'checksum_mismatch' });
    return;
  }
  // Only if the row still holds exactly the value we copied and nobody set a key meanwhile.
  const n = await o.prisma.$executeRawUnsafe(
    `UPDATE ${q(col.table)} SET ${q(keyColumnFor(col.column))} = $1 WHERE id = $2 AND ${q(keyColumnFor(col.column))} IS NULL AND md5(${q(col.column)}) = $3`,
    key,
    id,
    md5(row.value),
  );
  if (n === 1) report.migrated++;
  else {
    await o.storage.delete(key).catch(() => undefined);
    report.skipped['changed_meanwhile'] = (report.skipped['changed_meanwhile'] ?? 0) + 1;
  }
}

async function finalizeRow(o: MigrationOptions, col: LegacyDocColumn, id: string, report: ColumnReport) {
  const row = await readValue(o, col, id);
  if (!row || !row.key) return;
  const plan = planValue(row.value, col);
  if ('reason' in plan) {
    report.failed.push({ id, reason: plan.reason });
    return;
  }
  if (!(await o.storage.exists(row.key))) {
    report.failed.push({ id, reason: 'object_missing' });
    return;
  }
  const back = await o.storage.get(row.key);
  if (sha256(back.body) !== sha256(plan.body)) {
    report.failed.push({ id, reason: 'checksum_mismatch' });
    return;
  }
  const n = await o.prisma.$executeRawUnsafe(
    `UPDATE ${q(col.table)} SET ${q(col.column)} = NULL WHERE id = $1 AND ${q(keyColumnFor(col.column))} = $2 AND md5(${q(col.column)}) = $3`,
    id,
    row.key,
    md5(row.value),
  );
  if (n === 1) report.migrated++;
  else report.skipped['changed_meanwhile'] = (report.skipped['changed_meanwhile'] ?? 0) + 1;
}
