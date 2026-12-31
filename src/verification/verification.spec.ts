import {
  deriveSubjectStatus,
  effectiveDocStatus,
  DocLike,
} from './verification-status.util';
import {
  REQUIRED_SLOTS,
  isAllowedSlot,
  isRequiredSlot,
  slotsFor,
  maxFileBytes,
  signedUrlTtlSeconds,
  enforceVerificationDocs,
} from './verification.config';
import { detectVerificationFileType } from './file-type.util';
import {
  buildDocumentKey,
  DocumentStorage,
  DocumentStorageNotConfiguredError,
} from './storage/document-storage';
import { InMemoryDocumentStorage } from './storage/in-memory-document-storage';
import { R2DocumentStorage } from './storage/r2-document-storage';

const NOW = new Date('2026-12-25T10:00:00Z');
const doc = (docType: any, status: any, extra: Partial<DocLike> = {}): DocLike => ({
  docType,
  status,
  expiresAt: null,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  ...extra,
});

describe('required slot config', () => {
  it('pharmacy and hospital require RDB full, sector licence and owner ID; NCSA/RDB cert optional', () => {
    for (const t of ['PHARMACY', 'HOSPITAL'] as const) {
      expect(REQUIRED_SLOTS[t].sort()).toEqual(
        ['OWNER_ID_OR_PASSPORT', 'RDB_FULL_REGISTRATION', 'SECTOR_LICENCE'].sort(),
      );
      expect(isRequiredSlot(t, 'NCSA_DATA_PROTECTION_CERT')).toBe(false);
      expect(isAllowedSlot(t, 'NCSA_DATA_PROTECTION_CERT')).toBe(true);
      expect(isAllowedSlot(t, 'RDB_CERTIFICATE')).toBe(true);
    }
  });
  it('branch requires only the sector licence; owner ID is not a branch slot; OTHER is always allowed', () => {
    expect(REQUIRED_SLOTS.BRANCH).toEqual(['SECTOR_LICENCE']);
    expect(isAllowedSlot('BRANCH', 'OWNER_ID_OR_PASSPORT')).toBe(false);
    expect(isAllowedSlot('BRANCH', 'OTHER')).toBe(true);
    expect(slotsFor('BRANCH')).toEqual([{ docType: 'SECTOR_LICENCE', required: true }]);
  });
  it('slotsFor lists required before optional', () => {
    const s = slotsFor('PHARMACY');
    expect(s.slice(0, 3).every((x) => x.required)).toBe(true);
    expect(s.slice(3).every((x) => !x.required)).toBe(true);
  });
});

describe('env helpers', () => {
  it('file size default 5 MB with override and garbage fallback', () => {
    expect(maxFileBytes({} as any)).toBe(5 * 1024 * 1024);
    expect(maxFileBytes({ VERIFICATION_MAX_FILE_BYTES: '1000' } as any)).toBe(1000);
    expect(maxFileBytes({ VERIFICATION_MAX_FILE_BYTES: 'x' } as any)).toBe(5 * 1024 * 1024);
  });
  it('signed URL ttl defaults to 5 minutes and is clamped', () => {
    expect(signedUrlTtlSeconds({} as any)).toBe(300);
    expect(signedUrlTtlSeconds({ DOCUMENT_URL_TTL_SECONDS: '5' } as any)).toBe(30);
    expect(signedUrlTtlSeconds({ DOCUMENT_URL_TTL_SECONDS: '99999' } as any)).toBe(900);
  });
  it('enforcement is off unless exactly "true"', () => {
    expect(enforceVerificationDocs({} as any)).toBe(false);
    expect(enforceVerificationDocs({ ENFORCE_VERIFICATION_DOCS: 'false' } as any)).toBe(false);
    expect(enforceVerificationDocs({ ENFORCE_VERIFICATION_DOCS: 'TRUE' } as any)).toBe(true);
  });
});

describe('status derivation', () => {
  const accepted = ['RDB_FULL_REGISTRATION', 'SECTOR_LICENCE', 'OWNER_ID_OR_PASSPORT'].map((t) =>
    doc(t, 'ACCEPTED'),
  );
  it('no documents -> UNVERIFIED', () => {
    expect(deriveSubjectStatus('PHARMACY', [], NOW)).toBe('UNVERIFIED');
  });
  it('all required accepted -> VERIFIED', () => {
    expect(deriveSubjectStatus('PHARMACY', accepted, NOW)).toBe('VERIFIED');
  });
  it('optional documents do not matter for VERIFIED', () => {
    expect(deriveSubjectStatus('PHARMACY', [...accepted, doc('NCSA_DATA_PROTECTION_CERT', 'REJECTED')], NOW)).toBe('VERIFIED');
  });
  it('one required missing -> not VERIFIED', () => {
    expect(deriveSubjectStatus('PHARMACY', accepted.slice(0, 2), NOW)).toBe('UNVERIFIED');
  });
  it('pending upload -> PENDING_REVIEW', () => {
    expect(deriveSubjectStatus('PHARMACY', [...accepted.slice(0, 2), doc('OWNER_ID_OR_PASSPORT', 'PENDING_REVIEW')], NOW)).toBe('PENDING_REVIEW');
  });
  it('a rejected required doc -> REJECTED even with another pending', () => {
    expect(
      deriveSubjectStatus('PHARMACY', [doc('SECTOR_LICENCE', 'REJECTED'), doc('RDB_FULL_REGISTRATION', 'PENDING_REVIEW')], NOW),
    ).toBe('REJECTED');
  });
  it('accepted but past expiry -> EXPIRED, and is never VERIFIED', () => {
    const expired = accepted.map((d) =>
      d.docType === 'SECTOR_LICENCE' ? { ...d, expiresAt: new Date('2026-12-24T00:00:00Z') } : d,
    );
    expect(effectiveDocStatus(expired[1], NOW)).toBe('EXPIRED');
    expect(deriveSubjectStatus('PHARMACY', expired, NOW)).toBe('EXPIRED');
  });
  it('the newest document of a slot wins', () => {
    const old = doc('SECTOR_LICENCE', 'REJECTED', { createdAt: new Date('2026-11-01T00:00:00Z') });
    const docs = [old, ...accepted];
    expect(deriveSubjectStatus('PHARMACY', docs, NOW)).toBe('VERIFIED');
  });
  it('branch needs its licence and a verified/operating parent', () => {
    const lic = [doc('SECTOR_LICENCE', 'ACCEPTED')];
    expect(deriveSubjectStatus('BRANCH', lic, NOW, { parentOk: true })).toBe('VERIFIED');
    expect(deriveSubjectStatus('BRANCH', lic, NOW, { parentOk: false })).toBe('PENDING_REVIEW');
    expect(deriveSubjectStatus('BRANCH', [], NOW)).toBe('UNVERIFIED');
  });
});

describe('magic-number validation', () => {
  const pdf = Buffer.from('%PDF-1.7\n...');
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  it('accepts PDF, JPEG, PNG, WebP by content', () => {
    expect(detectVerificationFileType(pdf)).toBe('application/pdf');
    expect(detectVerificationFileType(jpg)).toBe('image/jpeg');
    expect(detectVerificationFileType(png)).toBe('image/png');
    expect(detectVerificationFileType(webp)).toBe('image/webp');
  });
  it('rejects a Windows executable or script renamed to .pdf', () => {
    expect(detectVerificationFileType(Buffer.from('MZ\x90\x00\x03\x00', 'latin1'))).toBeNull();
    expect(detectVerificationFileType(Buffer.from('<html><script>1</script>'))).toBeNull();
    expect(detectVerificationFileType(Buffer.from('GIF89a'))).toBeNull();
  });
  it('rejects RIFF that is not WebP, and empty/short buffers', () => {
    expect(detectVerificationFileType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]))).toBeNull();
    expect(detectVerificationFileType(Buffer.alloc(0))).toBeNull();
    expect(detectVerificationFileType(Buffer.from('%PD'))).toBeNull();
  });
});

describe('object keys', () => {
  it('are provider-neutral, random and never contain a filename', () => {
    const a = buildDocumentKey('PHARMACY', 'sub-1', 'doc-1');
    const b = buildDocumentKey('PHARMACY', 'sub-1', 'doc-1');
    expect(a).toMatch(/^verification\/pharmacy\/sub-1\/doc-1-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
  it('strips path tricks from ids', () => {
    expect(buildDocumentKey('PHARMACY', '../../etc', 'x/y')).toMatch(/^verification\/pharmacy\/etc\/xy-/);
  });
});

/** Contract any DocumentStorage implementation must satisfy (run against the fake here). */
function storageContract(make: () => DocumentStorage) {
  it('put / exists / getSignedUrl / delete round trip', async () => {
    const s = make();
    expect(s.isConfigured()).toBe(true);
    const key = 'verification/pharmacy/p1/d1-aaaa';
    expect(await s.exists(key)).toBe(false);
    await s.put(key, Buffer.from('%PDF-1.4'), { contentType: 'application/pdf' });
    expect(await s.exists(key)).toBe(true);
    const signed = await s.getSignedUrl(key, { ttlSeconds: 300 });
    expect(signed.url).toBeTruthy();
    expect(signed.expiresAt.getTime()).toBeGreaterThan(Date.now() + 290_000);
    expect(signed.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 301_000);
    await s.delete(key);
    expect(await s.exists(key)).toBe(false);
    await expect(s.delete(key)).resolves.toBeUndefined(); // idempotent
  });
}
describe('DocumentStorage contract (in-memory fake)', () => {
  storageContract(() => new InMemoryDocumentStorage());
  it('records the signed URL ttl', async () => {
    const s = new InMemoryDocumentStorage();
    await s.put('k', Buffer.from('x'), { contentType: 'application/pdf' });
    await s.getSignedUrl('k', { ttlSeconds: 300 });
    expect(s.signed).toEqual([{ key: 'k', ttlSeconds: 300 }]);
  });
});

describe('R2DocumentStorage fails closed', () => {
  it('is not configured without env and every call throws a clear error', async () => {
    const r2 = new R2DocumentStorage({} as any);
    expect(r2.isConfigured()).toBe(false);
    await expect(r2.put('k', Buffer.from('x'), { contentType: 'application/pdf' })).rejects.toBeInstanceOf(
      DocumentStorageNotConfiguredError,
    );
    await expect(r2.getSignedUrl('k', { ttlSeconds: 300 })).rejects.toThrow('document storage is not configured');
    await expect(r2.exists('k')).rejects.toBeInstanceOf(DocumentStorageNotConfiguredError);
    await expect(r2.delete('k')).rejects.toBeInstanceOf(DocumentStorageNotConfiguredError);
  });
  it('is configured with the R2 vars (bucket can be DOCUMENT_R2_BUCKET or R2_BUCKET)', () => {
    const base = { R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' };
    expect(new R2DocumentStorage({ ...base, DOCUMENT_R2_BUCKET: 'b' } as any).isConfigured()).toBe(true);
    expect(new R2DocumentStorage({ ...base, R2_BUCKET: 'b' } as any).isConfigured()).toBe(true);
    expect(new R2DocumentStorage(base as any).isConfigured()).toBe(false);
  });
  it('produces a presigned URL locally with the requested expiry (no network)', async () => {
    const r2 = new R2DocumentStorage({
      R2_ACCOUNT_ID: 'acct',
      R2_ACCESS_KEY_ID: 'test-key-id',
      R2_SECRET_ACCESS_KEY: 'test-secret-value',
      DOCUMENT_R2_BUCKET: 'bkt',
    } as any);
    const { url } = await r2.getSignedUrl('verification/pharmacy/p/d-abc', { ttlSeconds: 300 });
    expect(url).toContain('X-Amz-Expires=300');
    expect(url).toContain('verification/pharmacy/p/d-abc');
  });
});
