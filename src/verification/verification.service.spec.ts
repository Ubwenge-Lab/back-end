import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { VerificationService, cleanText, toDocView } from './verification.service';
import { VerificationController } from './verification.controller';
import { InMemoryDocumentStorage } from './storage/in-memory-document-storage';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { PDF, pdfFile, setup } from './verification.testing';

const owner = (sub: string, role = 'PHARMACY') => ({ sub, role, email: 'x@example.com' });

describe('ownership and role checks', () => {
  it('applicant A cannot read or write applicant B subject (404)', async () => {
    const { svc } = setup();
    await expect(svc.checklistFor(owner('uA'), 'PHARMACY', 'ph-B')).rejects.toThrow('not found');
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-B', pdfFile(), { docType: 'SECTOR_LICENCE' } as any)).rejects.toThrow('not found');
    await expect(svc.removeOwn(owner('uA'), 'PHARMACY', 'ph-B', 'x')).rejects.toThrow('not found');
  });
  it('owns own subject', async () => {
    const { svc } = setup();
    const c = await svc.checklistFor(owner('uA'), 'PHARMACY', 'ph-A');
    expect(c.subjectId).toBe('ph-A');
    expect(c.slots.filter((s) => s.required).map((s) => s.docType)).toEqual([
      'RDB_FULL_REGISTRATION', 'SECTOR_LICENCE', 'OWNER_ID_OR_PASSPORT',
    ]);
    expect(c.verificationStatus).toBe('UNVERIFIED');
  });
  it('a pharmacist, doctor, patient or admin id never resolves a subject', async () => {
    const { svc } = setup();
    for (const role of ['PHARMACIST', 'DOCTOR', 'PATIENT', 'SYSTEM_ADMIN', 'SUPER_ADMIN', 'CASHIER']) {
      await expect(svc.checklistFor({ sub: 'uA', role }, 'PHARMACY', 'ph-A')).rejects.toThrow('not found');
      expect(await svc.myChecklists({ sub: 'uA', role })).toEqual([]);
    }
  });
  it('a pharmacy owner cannot use the hospital or branch subject types, and vice versa', async () => {
    const { svc } = setup();
    await expect(svc.checklistFor(owner('uA'), 'BRANCH', 'b-1')).rejects.toThrow('not found');
    await expect(svc.checklistFor(owner('uM', 'BRANCH_MANAGER'), 'PHARMACY', 'ph-A')).rejects.toThrow('not found');
    expect((await svc.checklistFor(owner('uM', 'BRANCH_MANAGER'), 'BRANCH', 'b-1')).subjectId).toBe('b-1');
    expect((await svc.checklistFor(owner('uH', 'HOSPITAL_ADMIN'), 'HOSPITAL', 'h-1')).subjectId).toBe('h-1');
  });
  it('controller allows only the three owner roles', () => {
    const roles: string[] = new Reflector().get(ROLES_KEY, VerificationController);
    expect(roles.sort()).toEqual(['BRANCH_MANAGER', 'HOSPITAL_ADMIN', 'PHARMACY']);
    for (const bad of ['PATIENT', 'DOCTOR', 'PHARMACIST', 'SYSTEM_ADMIN', 'SUPER_ADMIN']) {
      expect(roles).not.toContain(bad);
    }
  });
});

describe('upload validation', () => {
  it('stores a valid PDF under a provider-neutral key and returns no key or url', async () => {
    const { svc, storage, audit, docs } = setup();
    const view: any = await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), {
      docType: 'SECTOR_LICENCE', issuer: ' Rwanda FDA <b>', referenceNumber: 'LIC-1\n2',
    } as any);
    expect(view.status).toBe('PENDING_REVIEW');
    expect(view.contentType).toBe('application/pdf');
    expect(view.issuer).toBe('Rwanda FDA b');
    expect(view.referenceNumber).toBe('LIC-1 2');
    expect(JSON.stringify(view)).not.toMatch(/storageKey|verification\/|memory:/);
    const key = docs.rows[0].storageKey as string;
    expect(key).toMatch(/^verification\/pharmacy\/ph-A\/[0-9a-f-]{36}-[0-9a-f]{32}$/);
    expect(storage.objects.get(key)!.contentType).toBe('application/pdf');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'VERIFICATION_DOCUMENT_UPLOADED', actorId: 'uA' }));
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain('%PDF');
  });
  it('rejects an .exe renamed to .pdf (decided on the bytes, not the name)', async () => {
    const { svc, storage } = setup();
    const exe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1');
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(exe), { docType: 'SECTOR_LICENCE' } as any)).rejects.toThrow('unsupported file type');
    expect(storage.objects.size).toBe(0);
  });
  it('rejects oversize files with 413 and empty/missing files with 400', async () => {
    const { svc } = setup();
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(5 * 1024 * 1024)]);
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(big), { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({ status: 413 });
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', undefined, { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({ status: 400 });
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(Buffer.alloc(0)), { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({ status: 400 });
  });
  it('honours the VERIFICATION_MAX_FILE_BYTES override', async () => {
    process.env.VERIFICATION_MAX_FILE_BYTES = '10';
    try {
      const { svc } = setup();
      await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({ status: 413 });
    } finally {
      delete process.env.VERIFICATION_MAX_FILE_BYTES;
    }
  });
  it('answers 503 "document storage is not configured" and still serves the checklist', async () => {
    const { svc } = setup({ configured: false });
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({
      status: 503, message: 'document storage is not configured',
    });
    const c = await svc.checklistFor(owner('uA'), 'PHARMACY', 'ph-A');
    expect(c.storageConfigured).toBe(false);
  });
  it('rejects slots that do not apply to the subject type and past expiry dates', async () => {
    const { svc } = setup();
    await expect(svc.upload(owner('uM', 'BRANCH_MANAGER'), 'BRANCH', 'b-1', pdfFile(), { docType: 'OWNER_ID_OR_PASSPORT' } as any)).rejects.toThrow('does not apply');
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE', expiresAt: '2020-01-01T00:00:00Z' } as any)).rejects.toThrow('future');
  });
});

describe('replace, delete, status maintenance', () => {
  it('replacing a PENDING document removes the old object and row', async () => {
    const { svc, storage, docs } = setup();
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    const oldKey = docs.rows[0].storageKey;
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    expect(docs.rows).toHaveLength(1);
    expect(storage.objects.has(oldKey)).toBe(false);
    expect(storage.objects.size).toBe(1);
  });
  it('an ACCEPTED document cannot be replaced or removed by the applicant', async () => {
    const { svc, docs } = setup();
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    docs.rows[0].status = 'ACCEPTED';
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any)).rejects.toMatchObject({ status: 409 });
    await expect(svc.removeOwn(owner('uA'), 'PHARMACY', 'ph-A', docs.rows[0].id)).rejects.toMatchObject({ status: 409 });
  });
  it('an expired ACCEPTED document can be replaced', async () => {
    const { svc, docs } = setup();
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE', expiresAt: '2027-01-01T00:00:00Z' } as any, {}, new Date('2026-12-01'));
    docs.rows[0].status = 'ACCEPTED';
    await expect(svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any, {}, new Date('2027-02-01'))).resolves.toBeDefined();
  });
  it('deleting a REJECTED document works and is audited; other subjects cannot be addressed by id', async () => {
    const { svc, docs, audit, storage } = setup();
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    docs.rows[0].status = 'REJECTED';
    // B tries to delete A's document through B's own subject id
    await expect(svc.removeOwn(owner('uB'), 'PHARMACY', 'ph-B', docs.rows[0].id)).rejects.toThrow('Document not found');
    await svc.removeOwn(owner('uA'), 'PHARMACY', 'ph-A', docs.rows[0].id);
    expect(docs.rows).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'VERIFICATION_DOCUMENT_REMOVED' }));
  });
  it('subject verificationStatus follows the documents (UNVERIFIED -> PENDING_REVIEW -> VERIFIED)', async () => {
    const { svc, docs, pharmacies } = setup();
    await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    expect(pharmacies.rows[0].verificationStatus).toBe('PENDING_REVIEW');
    for (const t of ['RDB_FULL_REGISTRATION', 'OWNER_ID_OR_PASSPORT']) {
      await svc.upload(owner('uA'), 'PHARMACY', 'ph-A', pdfFile(), { docType: t } as any);
    }
    docs.rows.forEach((d) => (d.status = 'ACCEPTED'));
    expect(await svc.recomputeSubject('PHARMACY', 'ph-A')).toBe('VERIFIED');
    expect(pharmacies.rows[0].verificationStatus).toBe('VERIFIED');
    expect(await svc.recomputeSubject('PHARMACY', 'ph-A')).toBe('VERIFIED'); // idempotent
  });
  it('a branch with an accepted licence is VERIFIED when its pharmacy already operates (grandfathered)', async () => {
    const { svc, docs, branches } = setup();
    await svc.upload(owner('uM', 'BRANCH_MANAGER'), 'BRANCH', 'b-1', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    docs.rows[0].status = 'ACCEPTED';
    expect(await svc.recomputeSubject('BRANCH', 'b-1')).toBe('VERIFIED');
    branches.rows[0].pharmacy = { verificationStatus: 'UNVERIFIED', status: 'PENDING' };
    expect(await svc.recomputeSubject('BRANCH', 'b-1')).toBe('PENDING_REVIEW');
  });
  it('deleteAllForSubject removes rows and stored objects', async () => {
    const { svc, storage, docs } = setup();
    await svc.upload(owner('uM', 'BRANCH_MANAGER'), 'BRANCH', 'b-1', pdfFile(), { docType: 'SECTOR_LICENCE' } as any);
    expect(await svc.deleteAllForSubject('BRANCH', 'b-1')).toBe(1);
    expect(docs.rows).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
  });
});

describe('helpers', () => {
  it('cleanText strips control chars and angle brackets and caps length', () => {
    expect(cleanText('a\u0000b<script>', 50)).toBe('a b script');
    expect(cleanText('x'.repeat(500), 10)).toHaveLength(10);
    expect(cleanText('   ', 10)).toBeNull();
    expect(cleanText(42, 10)).toBeNull();
  });
  it('toDocView never exposes the storage key or reviewer id', () => {
    const v = toDocView({ id: '1', storageKey: 'secret', reviewedByUserId: 'u', docType: 'OTHER', status: 'PENDING_REVIEW', contentType: 'application/pdf', sizeBytes: 1, createdAt: new Date() });
    expect(Object.keys(v)).not.toContain('storageKey');
    expect(Object.keys(v)).not.toContain('reviewedByUserId');
  });
});
