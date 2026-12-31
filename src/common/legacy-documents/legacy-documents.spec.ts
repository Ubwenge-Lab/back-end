import { readFileSync } from 'fs';
import { join } from 'path';
import { InMemoryDocumentStorage } from '../../verification/storage/in-memory-document-storage';
import {
  LEGACY_DOCUMENT_COLUMNS,
  LEGACY_FIELD_NAMES,
  OPAQUE_CONTENT_TYPE,
  keyColumnFor,
} from './legacy-document-columns';
import { addKeySelects, clearStaleKeys, hydrateLegacyDocuments } from './legacy-document-hooks';
import { setLegacyDocumentStorage } from './legacy-document-store';
import { planValue } from './legacy-document-migration';

const schema = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');
function models(): Record<string, { fields: Set<string>; map?: string }> {
  const out: Record<string, { fields: Set<string>; map?: string }> = {};
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const fields = new Set<string>();
    for (const l of m[2].split('\n')) {
      const f = /^\s{2}(\w+)\s+\w+/.exec(l);
      if (f) fields.add(f[1]);
    }
    out[m[1]] = { fields, map: /@@map\("(\w+)"\)/.exec(m[2])?.[1] };
  }
  return out;
}

describe('legacy document registry matches the schema', () => {
  const ms = models();
  it('every registered column and its key column exist, with the right table name', () => {
    for (const c of LEGACY_DOCUMENT_COLUMNS) {
      expect(ms[c.model]).toBeDefined();
      expect(ms[c.model].map).toBe(c.table);
      expect(ms[c.model].fields.has(c.column)).toBe(true);
      expect(ms[c.model].fields.has(keyColumnFor(c.column))).toBe(true);
    }
  });
  it('any model with a field of a registered name is itself registered (name-based hooks are safe)', () => {
    const registered = new Set(LEGACY_DOCUMENT_COLUMNS.map((c) => `${c.model}.${c.column}`));
    for (const [name, m] of Object.entries(ms)) {
      for (const f of m.fields) {
        if (LEGACY_FIELD_NAMES.has(f)) expect(registered.has(`${name}.${f}`)).toBe(true);
      }
    }
  });
});

describe('query hooks', () => {
  it('selects the key next to a selected legacy column, at any depth', () => {
    const args: any = {
      select: { id: true, rdbCertificate: true, pharmacy: { select: { pharmacyLicense: true, name: true } } },
      include: { order: { select: { prescriptionImageUrl: true } } },
    };
    addKeySelects(args);
    expect(args.select.rdbCertificateStorageKey).toBe(true);
    expect(args.select.pharmacy.select.pharmacyLicenseStorageKey).toBe(true);
    expect(args.include.order.select.prescriptionImageUrlStorageKey).toBe(true);
    const plain: any = { where: { id: 'x' } };
    addKeySelects(plain);
    expect(plain).toEqual({ where: { id: 'x' } });
  });
  it('writing a new value clears a stale key; other writes and reads are untouched', () => {
    const u: any = { data: { fileUrl: 'data:x', fileName: 'a' } };
    clearStaleKeys('update', u);
    expect(u.data.fileUrlStorageKey).toBeNull();
    const up: any = { update: { fileUrl: null }, create: { fileUrl: 'x' } };
    clearStaleKeys('upsert', up);
    expect(up.update.fileUrlStorageKey).toBeNull();
    expect(up.create.fileUrlStorageKey).toBeUndefined();
    const other: any = { data: { fileName: 'a' } };
    clearStaleKeys('update', other);
    expect(other.data.fileUrlStorageKey).toBeUndefined();
    const read: any = { data: { fileUrl: 'x' } };
    clearStaleKeys('findMany', read);
    expect(read.data.fileUrlStorageKey).toBeUndefined();
    const explicit: any = { data: { fileUrl: 'x', fileUrlStorageKey: 'k' } };
    clearStaleKeys('update', explicit);
    expect(explicit.data.fileUrlStorageKey).toBe('k');
  });
});

describe('read path: storage first, legacy fallback', () => {
  let storage: InMemoryDocumentStorage;
  beforeEach(() => {
    storage = new InMemoryDocumentStorage();
    setLegacyDocumentStorage(storage);
  });
  afterAll(() => setLegacyDocumentStorage(null));

  it('migrated row (legacy cleared) is rebuilt as the same data URI; keys never leak', async () => {
    await storage.put('k1', Buffer.from('%PDF-1.4 hi'), { contentType: 'application/pdf' });
    const row: any = { id: 'a', rdbCertificate: null, rdbCertificateStorageKey: 'k1', name: 'P' };
    await hydrateLegacyDocuments(row);
    expect(row.rdbCertificate).toBe(`data:application/pdf;base64,${Buffer.from('%PDF-1.4 hi').toString('base64')}`);
    expect('rdbCertificateStorageKey' in row).toBe(false);
  });
  it('storage wins over a legacy value that is still present', async () => {
    await storage.put('k1', Buffer.from('%PDF-1.4 new'), { contentType: 'application/pdf' });
    const row: any = { fileUrl: 'data:application/pdf;base64,AAAA', fileUrlStorageKey: 'k1' };
    await hydrateLegacyDocuments(row);
    expect(row.fileUrl).toContain(Buffer.from('%PDF-1.4 new').toString('base64'));
  });
  it('opaque (encrypted) values come back byte-for-byte as the stored string', async () => {
    await storage.put('k2', Buffer.from('aabb:ccdd', 'utf8'), { contentType: OPAQUE_CONTENT_TYPE });
    const row: any = { fileUrl: null, fileUrlStorageKey: 'k2' };
    await hydrateLegacyDocuments(row);
    expect(row.fileUrl).toBe('aabb:ccdd');
  });
  it('rows without a key keep their legacy value; nested lists are handled', async () => {
    await storage.put('k3', Buffer.from('%PDF-1.4 n'), { contentType: 'application/pdf' });
    const res: any = [
      { id: 1, pharmacy: { pharmacyLicense: 'data:legacy', pharmacyLicenseStorageKey: null } },
      { id: 2, branch: { pharmacyLicense: null, pharmacyLicenseStorageKey: 'k3' } },
    ];
    await hydrateLegacyDocuments(res);
    expect(res[0].pharmacy.pharmacyLicense).toBe('data:legacy');
    expect(res[1].branch.pharmacyLicense).toMatch(/^data:application\/pdf;base64,/);
    expect(JSON.stringify(res)).not.toContain('StorageKey');
  });
  it('storage not configured: legacy value stays, no throw; read failure keeps legacy value', async () => {
    setLegacyDocumentStorage(new InMemoryDocumentStorage(false));
    const a: any = { fileUrl: 'data:legacy', fileUrlStorageKey: 'k9' };
    await hydrateLegacyDocuments(a);
    expect(a.fileUrl).toBe('data:legacy');
    setLegacyDocumentStorage(storage);
    const b: any = { fileUrl: 'data:legacy', fileUrlStorageKey: 'missing' };
    await hydrateLegacyDocuments(b);
    expect(b.fileUrl).toBe('data:legacy');
  });
});

describe('planValue', () => {
  const file = LEGACY_DOCUMENT_COLUMNS.find((c) => c.model === 'Pharmacy' && c.column === 'rdbCertificate')!;
  const mixed = LEGACY_DOCUMENT_COLUMNS.find((c) => c.model === 'DiagnosticOrder')!;
  const pdf = `data:application/pdf;base64,${Buffer.from('%PDF-1.4 x').toString('base64')}`;
  it('stores the decoded file with the type its bytes prove, not the declared one', () => {
    const p: any = planValue(pdf.replace('application/pdf', 'text/html'), file);
    expect(p.contentType).toBe('application/pdf');
    expect(p.body.toString()).toBe('%PDF-1.4 x');
  });
  it('refuses unknown content, plain URLs and invalid base64', () => {
    expect(planValue(`data:text/html;base64,${Buffer.from('<b>').toString('base64')}`, file)).toEqual({ reason: 'unrecognised_file_type' });
    expect(planValue('https://example.test/a.pdf', file)).toEqual({ reason: 'not_a_data_uri' });
    expect(planValue('data:application/pdf;base64,@@@', file)).toEqual({ reason: 'not_a_data_uri' });
  });
  it('encrypted envelopes are allowed only on mixed columns', () => {
    expect((planValue('aabb:ccdd', mixed) as any).contentType).toBe(OPAQUE_CONTENT_TYPE);
    expect(planValue('aabb:ccdd', file)).toEqual({ reason: 'not_a_data_uri' });
  });
});
