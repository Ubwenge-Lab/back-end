import { PrismaClient } from '@prisma/client';
import { createHash } from 'crypto';
import { InMemoryDocumentStorage } from '../../verification/storage/in-memory-document-storage';
import { createAuditEncryptionExtension } from '../../prisma/prisma.extension';
import { reportState, runMigration } from './legacy-document-migration';
import { setLegacyDocumentStorage } from './legacy-document-store';

/**
 * Real-Postgres rehearsal of the legacy document migration: dry run writes nothing, copy is
 * idempotent and leaves the legacy value alone, finalize verifies before clearing, reads prefer
 * storage, a new value clears a stale key. Runs only with PG_INTEGRATION_URL (scratch DB).
 */
const url = process.env.PG_INTEGRATION_URL;
const d = url ? describe : describe.skip;

const pdfBytes = Buffer.from('%PDF-1.4 legacy document body');
const pdfUri = `data:application/pdf;base64,${pdfBytes.toString('base64')}`;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

d('legacy documents against real Postgres', () => {
  let prisma: PrismaClient;
  let ext: any;
  let storage: InMemoryDocumentStorage;
  const tag = `ld${Date.now()}`;
  const ids: Record<string, string> = {};
  const logs: string[] = [];
  const only = ['Hospital.rdbCertificate'];
  const run = (over: Partial<Parameters<typeof runMigration>[0]> = {}) =>
    runMigration({
      prisma,
      storage,
      apply: false,
      finalize: false,
      batchSize: 2,
      only,
      log: (l) => logs.push(l),
      ...over,
    });
  const raw = async (id: string) =>
    (
      await prisma.$queryRawUnsafe<{ v: string | null; k: string | null }[]>(
        `SELECT "rdbCertificate" AS v, "rdbCertificateStorageKey" AS k FROM hospitals WHERE id = $1`,
        id,
      )
    )[0];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    ext = prisma.$extends(createAuditEncryptionExtension());
    storage = new InMemoryDocumentStorage();
    setLegacyDocumentStorage(storage);
    const mk = async (n: string, cert: string | null) => {
      const u = await prisma.user.create({
        data: { email: `${tag}-${n}@example.test`, password: 'x', role: 'HOSPITAL_ADMIN' as any },
      });
      const h = await prisma.hospital.create({
        data: { userId: u.id, name: `${tag}-${n}`, address: 'x', phone: '0', rdbCertificate: cert } as any,
      });
      ids[n] = h.id;
    };
    await mk('pdf', pdfUri);
    await mk('html', `data:application/pdf;base64,${Buffer.from('<html>x</html>').toString('base64')}`);
    await mk('url', 'https://example.test/cert.pdf');
    await mk('none', null);
    await mk('tamper', pdfUri);
    await mk('race', pdfUri);
  });

  afterAll(async () => {
    setLegacyDocumentStorage(null);
    await prisma.hospital.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it('report counts legacy only / storage only / both without writing', async () => {
    const [r] = await reportState(prisma, only);
    expect(r.legacyOnly).toBeGreaterThanOrEqual(5);
    expect(r.storageOnly).toBe(0);
    expect(r.both).toBe(0);
    expect(storage.objects.size).toBe(0);
  });

  it('dry run reports candidates and writes nothing', async () => {
    const [r] = await run();
    expect(r.candidates).toBeGreaterThanOrEqual(5);
    expect(storage.objects.size).toBe(0);
    expect((await raw(ids.pdf)).k).toBeNull();
    expect(logs.join('\n')).not.toContain(pdfBytes.toString('base64'));
  });

  it('copy: verified object + key, legacy value untouched, odd rows skipped and reported', async () => {
    const [r] = await run({ apply: true });
    expect(r.failed).toEqual([]);
    expect(r.skipped).toEqual({ unrecognised_file_type: 1, not_a_data_uri: 1 });
    const row = await raw(ids.pdf);
    expect(row.v).toBe(pdfUri);
    expect(row.k).toMatch(/^legacy\/hospitals\/[\w-]+\/rdbCertificate-[0-9a-f]+$/);
    const obj = storage.objects.get(row.k!)!;
    expect(obj.contentType).toBe('application/pdf');
    expect(sha(obj.body)).toBe(sha(pdfBytes));
    expect((await raw(ids.html)).k).toBeNull();
    expect((await raw(ids.url)).k).toBeNull();
  });

  it('is idempotent: a second run copies nothing new', async () => {
    const before = storage.objects.size;
    const [r] = await run({ apply: true });
    expect(r.migrated).toBe(0);
    expect(storage.objects.size).toBe(before);
  });

  it('a row changed during the copy is skipped and its object removed', async () => {
    const race = ids.race;
    const orig = storage.put.bind(storage);
    let hit = false;
    storage.put = async (k: string, b: Buffer, o: any) => {
      if (!hit && (await raw(race)).k === null && (await raw(race)).v === pdfUri) {
        hit = true;
        await prisma.$executeRawUnsafe(`UPDATE hospitals SET "rdbCertificate" = $1 WHERE id = $2`, pdfUri + 'AAAA', race);
      }
      return orig(k, b, o);
    };
    const [r] = await run({ apply: true, only });
    storage.put = orig;
    // 'race' was already migrated by the earlier copy; re-arm it by clearing the key
    expect(r.failed).toEqual([]);
    await prisma.$executeRawUnsafe(`UPDATE hospitals SET "rdbCertificateStorageKey" = NULL, "rdbCertificate" = $1 WHERE id = $2`, pdfUri, race);
    const before = storage.objects.size;
    storage.put = async (k: string, b: Buffer, o: any) => {
      await prisma.$executeRawUnsafe(`UPDATE hospitals SET "rdbCertificate" = $1 WHERE id = $2`, pdfUri + 'BBBB', race);
      return orig(k, b, o);
    };
    const [r2] = await run({ apply: true, only });
    storage.put = orig;
    expect(r2.skipped['changed_meanwhile']).toBe(1);
    expect((await raw(race)).k).toBeNull();
    expect(storage.objects.size).toBe(before);
    await prisma.$executeRawUnsafe(`UPDATE hospitals SET "rdbCertificate" = $1 WHERE id = $2`, pdfUri, race);
  });

  it('reads prefer storage; the response shape is the same data URI', async () => {
    const h = await ext.hospital.findUnique({ where: { id: ids.pdf }, select: { id: true, rdbCertificate: true } });
    expect(h.rdbCertificate).toBe(pdfUri);
    expect(Object.keys(h).sort()).toEqual(['id', 'rdbCertificate']);
    const full = await ext.hospital.findUnique({ where: { id: ids.pdf } });
    expect(full.rdbCertificate).toBe(pdfUri);
    expect('rdbCertificateStorageKey' in full).toBe(false);
  });

  it('finalize dry run changes nothing; finalize refuses a corrupted object and clears verified ones', async () => {
    await run({ finalize: true });
    expect((await raw(ids.pdf)).v).toBe(pdfUri);

    const tamperKey = (await raw(ids.tamper)).k!;
    storage.objects.set(tamperKey, { body: Buffer.from('%PDF-1.4 DIFFERENT'), contentType: 'application/pdf' });

    const [r] = await run({ finalize: true, apply: true });
    expect(r.failed.map((f) => f.reason)).toEqual(['checksum_mismatch']);
    expect((await raw(ids.tamper)).v).toBe(pdfUri); // legacy value kept
    const cleared = await raw(ids.pdf);
    expect(cleared.v).toBeNull();
    expect(cleared.k).not.toBeNull();
    // after clearing, the app still serves the document from storage
    const h = await ext.hospital.findUnique({ where: { id: ids.pdf }, select: { rdbCertificate: true } });
    expect(h.rdbCertificate).toBe(pdfUri);
  });

  it('writing a new value through the app clears the stale key', async () => {
    const next = `data:application/pdf;base64,${Buffer.from('%PDF-1.4 newer').toString('base64')}`;
    await ext.hospital.update({ where: { id: ids.pdf }, data: { rdbCertificate: next } });
    const row = await raw(ids.pdf);
    expect(row.k).toBeNull();
    expect(row.v).toBe(next);
    const h = await ext.hospital.findUnique({ where: { id: ids.pdf }, select: { rdbCertificate: true } });
    expect(h.rdbCertificate).toBe(next);
  });
});
