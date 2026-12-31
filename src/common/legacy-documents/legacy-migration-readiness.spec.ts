import { InMemoryDocumentStorage } from '../../verification/storage/in-memory-document-storage';
import { LEGACY_DOCUMENT_COLUMNS, keyColumnFor } from './legacy-document-columns';
import { missingKeyColumns, reportState, runMigration, selectColumns, stateSql, storageProbe } from './legacy-document-migration';

describe('migration readiness helpers', () => {
  it('selectColumns knows every registered column and refuses unknown targets', () => {
    expect(selectColumns()).toHaveLength(LEGACY_DOCUMENT_COLUMNS.length);
    expect(selectColumns(['Hospital.rdbCertificate'])).toHaveLength(1);
    expect(() => selectColumns(['Hospital.nope'])).toThrow(/unknown --only/);
  });

  it('the state query only touches fixed identifiers and never selects document content', () => {
    for (const c of LEGACY_DOCUMENT_COLUMNS) {
      const sql = stateSql(c);
      expect(sql).toContain(`"${c.table}"`);
      expect(sql).toContain(`"${keyColumnFor(c.column)}"`);
      expect(sql).toMatch(/^SELECT count\(\*\) FILTER/);
      expect(sql).not.toMatch(/SELECT\s+"/);
    }
  });

  it('reportState returns per-column counts for the four states', async () => {
    const prisma: any = {
      $queryRawUnsafe: jest.fn(async () => [{ legacy_only: 3n, storage_only: 2n, both_present: 1n, neither: 4n }]),
    };
    const rows = await reportState(prisma, ['Branch.licenseUrl']);
    expect(rows).toEqual([{ target: 'Branch.licenseUrl', legacyOnly: 3, storageOnly: 2, both: 1, neither: 4 }]);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('missingKeyColumns lists registered key columns the database does not have', async () => {
    const all = LEGACY_DOCUMENT_COLUMNS.map((c) => ({ table_name: c.table, column_name: keyColumnFor(c.column) }));
    const prisma: any = { $queryRawUnsafe: jest.fn(async () => all) };
    expect(await missingKeyColumns(prisma)).toEqual([]);
    prisma.$queryRawUnsafe = jest.fn(async () => all.slice(1));
    expect(await missingKeyColumns(prisma)).toHaveLength(1);
  });

  it('storageProbe writes, reads back and removes its object; a broken store fails before any row is touched', async () => {
    const s = new InMemoryDocumentStorage();
    await storageProbe(s);
    expect(s.objects.size).toBe(0);
    const broken = new InMemoryDocumentStorage();
    broken.put = async () => {
      throw new Error('denied');
    };
    await expect(storageProbe(broken)).rejects.toThrow();
  });

  it('runMigration rejects an unknown --only target', async () => {
    await expect(
      runMigration({ prisma: {} as any, storage: new InMemoryDocumentStorage(), apply: false, finalize: false, batchSize: 1, only: ['X.y'], log: () => undefined }),
    ).rejects.toThrow(/unknown --only/);
  });

  it('the CLI keeps its safety rules (source check)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../../scripts/migrate-legacy-documents.ts'), 'utf8') as string;
    expect(src).toContain('--confirm-host=');
    expect(src).toContain("arg('apply') === 'true'");
    expect(src).toContain('--report');
    expect(src).not.toMatch(/console\.(log|error)\([^)]*(DATABASE_URL|SECRET|ACCESS_KEY)/);
  });
});
