/**
 * Moves legacy base64 documents out of the database into document storage (R2).
 *
 *   REPORT (reads only, per-column counts): npx ts-node scripts/migrate-legacy-documents.ts --report
 *   DRY RUN (default, reads only):      npx ts-node scripts/migrate-legacy-documents.ts
 *   COPY (fills <column>StorageKey):    npx ts-node scripts/migrate-legacy-documents.ts --apply --confirm-host=<db host>
 *   VERIFY + CLEAR legacy column:       npx ts-node scripts/migrate-legacy-documents.ts --finalize --apply --confirm-host=<db host>
 *
 * Options: --report --batch-size=N (default 10) --limit=N --only=Model.column[,..]
 *          --storage=r2 (default) | --storage=fs --fs-dir=<dir> (rehearsal on a scratch DB only)
 *
 * Rules: nothing is written without --apply. The copy never touches the legacy value. Clearing it
 * needs a second, explicit run with --finalize, which re-reads every object and compares its
 * SHA-256 with the legacy value first. Document content, URLs and keys are never printed; only
 * counts and row ids are. Safe to stop and re-run at any time.
 *
 * R2 settings come from the environment (R2_ACCOUNT_ID or R2_ENDPOINT, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY, DOCUMENT_R2_BUCKET); the database from DATABASE_URL.
 */
import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import {
  missingKeyColumns,
  reportState,
  runMigration,
  storageProbe,
} from '../src/common/legacy-documents/legacy-document-migration';
import { R2DocumentStorage } from '../src/verification/storage/r2-document-storage';
import { FsDocumentStorage } from '../src/verification/storage/fs-document-storage';

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true';
}

function dbHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}

async function main() {
  const apply = arg('apply') === 'true';
  const finalize = arg('finalize') === 'true';
  const batchSize = Math.min(100, Math.max(1, Number(arg('batch-size') ?? 10) || 10));
  const limit = arg('limit') ? Math.max(1, Number(arg('limit'))) : undefined;
  const only = arg('only')?.split(',').filter(Boolean);
  const host = dbHost();
  if (!host) throw new Error('DATABASE_URL is missing or invalid');

  if (apply && arg('confirm-host') !== host) {
    console.error(`Refusing to write: pass --confirm-host=${host} to confirm this is the database you mean.`);
    process.exit(2);
  }

  const kind = arg('storage') ?? 'r2';
  const storage =
    kind === 'fs'
      ? new FsDocumentStorage(arg('fs-dir') ?? '')
      : new R2DocumentStorage();
  if (kind === 'fs' && !arg('fs-dir')) throw new Error('--storage=fs needs --fs-dir=<dir>');
  if (apply && !storage.isConfigured()) {
    console.error('Document storage is not configured in this environment; nothing was written.');
    process.exit(2);
  }

  const prisma = new PrismaClient();
  const report = arg('report') === 'true';
  if (report && (apply || finalize)) {
    console.error('--report is read-only and cannot be combined with --apply or --finalize.');
    process.exit(2);
  }
  console.log(
    `[legacy-documents] database host: ${host}; mode: ${apply ? (finalize ? 'FINALIZE (apply)' : 'COPY (apply)') : finalize ? 'finalize dry run' : 'dry run'}; storage: ${kind}`,
  );
  try {
    const missing = await missingKeyColumns(prisma);
    if (missing.length > 0) {
      console.error(
        `[legacy-documents] ${missing.length} storage-key column(s) are missing (${missing.slice(0, 3).join(', ')}...). Deploy the migrations first: npx prisma migrate deploy`,
      );
      process.exitCode = 2;
      return;
    }
    if (report) {
      const rows = await reportState(prisma, only);
      console.log('[legacy-documents] target | legacy only | storage only | both | none');
      for (const r of rows) {
        console.log(`[legacy-documents] ${r.target} | ${r.legacyOnly} | ${r.storageOnly} | ${r.both} | ${r.neither}`);
      }
      const t = rows.reduce((a, r) => ({ l: a.l + r.legacyOnly, s: a.s + r.storageOnly, b: a.b + r.both }), { l: 0, s: 0, b: 0 });
      console.log(`[legacy-documents] total: legacy only ${t.l}, storage only ${t.s}, both ${t.b}`);
      return;
    }
    if (apply) {
      await storageProbe(storage);
      console.log('[legacy-documents] storage probe ok (write, read back, delete)');
    }
    const reports = await runMigration({
      prisma,
      storage,
      apply,
      finalize,
      batchSize,
      limit,
      only,
      log: (l) => console.log(`[legacy-documents] ${l}`),
    });
    const failed = reports.flatMap((r) => r.failed.map((f) => `${r.target} ${f.id} ${f.reason}`));
    for (const f of failed) console.error(`[legacy-documents] FAILED ${f}`);
    if (failed.length > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(`[legacy-documents] error: ${(e as Error).name}`);
  process.exit(1);
});
