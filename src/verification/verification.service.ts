import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  VerificationDocType,
  VerificationStatus,
  VerificationSubjectType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { Role } from '../common/constants/role.enum';
import {
  buildDocumentKey,
  DOCUMENT_STORAGE,
  DocumentStorage,
  DocumentStorageNotConfiguredError,
  DocumentStorageUnavailableError,
} from './storage/document-storage';
import { detectVerificationFileType } from './file-type.util';
import {
  isAllowedSlot,
  maxFileBytes,
  SLOT_LABELS,
  slotsFor,
} from './verification.config';
import { deriveSubjectStatus, latestPerSlot, effectiveDocStatus } from './verification-status.util';
import { BRANCH_INHERITS_FROM_PHARMACY } from './verification.config';
import { UploadDocumentDto } from './dto/upload-document.dto';
import { reportSilentFailure } from '../observability/silent-failure';

export interface AuthUser {
  sub: string;
  role: string;
  email?: string;
}

export interface UploadedFileLike {
  buffer: Buffer;
  size: number;
}

export const ALLOWED_CONTENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
/** Hard cap on documents per subject (abuse guard). */
export const MAX_DOCUMENTS_PER_SUBJECT = 20;

const OWNER_ROLE: Record<VerificationSubjectType, Role> = {
  PHARMACY: Role.PHARMACY,
  HOSPITAL: Role.HOSPITAL_ADMIN,
  BRANCH: Role.BRANCH_MANAGER,
};

/** Strips control characters and angle brackets, collapses whitespace, caps the length. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const out = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
  return out || null;
}

/** What an applicant sees of a document. Never the storage key or reviewer identity. */
export function toDocView(d: any) {
  return {
    id: d.id as string,
    docType: d.docType as VerificationDocType,
    status: d.status,
    contentType: d.contentType as string,
    sizeBytes: d.sizeBytes as number,
    issuer: (d.issuer ?? null) as string | null,
    referenceNumber: (d.referenceNumber ?? null) as string | null,
    expiresAt: (d.expiresAt ?? null) as Date | null,
    rejectionReason: (d.rejectionReason ?? null) as string | null,
    reviewedAt: (d.reviewedAt ?? null) as Date | null,
    createdAt: d.createdAt as Date,
  };
}

@Injectable()
export class VerificationService {
  private readonly logger = new Logger(VerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(DOCUMENT_STORAGE) readonly storage: DocumentStorage,
    private readonly audit: AuditService,
  ) {}

  // ----- subject lookup ------------------------------------------------------------------

  /** The subject only if the caller owns/manages it AND has the matching role; otherwise 404. */
  async resolveOwned(user: AuthUser, type: VerificationSubjectType, id: string) {
    if (!id || id.length > 64 || user.role !== OWNER_ROLE[type]) {
      throw new NotFoundException('Verification subject not found');
    }
    const row =
      type === 'PHARMACY'
        ? await this.prisma.pharmacy.findFirst({ where: { id, userId: user.sub }, select: SUBJECT_SELECT.PHARMACY })
        : type === 'HOSPITAL'
          ? await this.prisma.hospital.findFirst({ where: { id, userId: user.sub }, select: SUBJECT_SELECT.HOSPITAL })
          : await this.prisma.branch.findFirst({ where: { id, managerId: user.sub }, select: SUBJECT_SELECT.BRANCH });
    if (!row) throw new NotFoundException('Verification subject not found');
    return { type, row: row as any };
  }

  /** Every subject the caller owns or manages (normally one). */
  async listOwnedSubjects(user: AuthUser) {
    const out: Array<{ type: VerificationSubjectType; row: any }> = [];
    if (user.role === Role.PHARMACY) {
      const row = await this.prisma.pharmacy.findFirst({ where: { userId: user.sub }, select: SUBJECT_SELECT.PHARMACY });
      if (row) out.push({ type: 'PHARMACY', row });
    } else if (user.role === Role.HOSPITAL_ADMIN) {
      const row = await this.prisma.hospital.findFirst({ where: { userId: user.sub }, select: SUBJECT_SELECT.HOSPITAL });
      if (row) out.push({ type: 'HOSPITAL', row });
    } else if (user.role === Role.BRANCH_MANAGER) {
      const row = await this.prisma.branch.findFirst({ where: { managerId: user.sub }, select: SUBJECT_SELECT.BRANCH });
      if (row) out.push({ type: 'BRANCH', row });
    }
    return out;
  }

  // ----- checklist -----------------------------------------------------------------------

  async checklist(type: VerificationSubjectType, row: any, now = new Date()) {
    const docs = await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId: row.id },
      orderBy: { createdAt: 'asc' },
    });
    const latest = latestPerSlot(docs);
    const slots = slotsFor(type).map((s) => {
      const d = latest.get(s.docType);
      return {
        docType: s.docType,
        label: SLOT_LABELS[s.docType],
        required: s.required,
        document: d ? { ...toDocView(d), status: effectiveDocStatus(d, now) } : null,
      };
    });
    return {
      subjectType: type,
      subjectId: row.id as string,
      subjectName: row.name as string,
      operatingStatus: (row.status ?? row.branchStatus) as string,
      verificationStatus: row.verificationStatus as VerificationStatus,
      verificationReason: (row.verificationReason ?? null) as string | null,
      inheritsFromPharmacy: type === 'BRANCH' && BRANCH_INHERITS_FROM_PHARMACY,
      storageConfigured: this.storage.isConfigured(),
      maxFileBytes: maxFileBytes(),
      allowedContentTypes: ALLOWED_CONTENT_TYPES,
      slots,
      otherDocuments: docs.filter((d) => d.docType === 'OTHER').map((d) => ({ ...toDocView(d), status: effectiveDocStatus(d, now) })),
    };
  }

  async myChecklists(user: AuthUser) {
    const subjects = await this.listOwnedSubjects(user);
    return Promise.all(subjects.map((s) => this.checklist(s.type, s.row)));
  }

  async checklistFor(user: AuthUser, type: VerificationSubjectType, id: string) {
    const s = await this.resolveOwned(user, type, id);
    return this.checklist(s.type, s.row);
  }

  // ----- upload / delete -----------------------------------------------------------------

  requireStorage() {
    if (!this.storage.isConfigured()) {
      throw new ServiceUnavailableException('document storage is not configured');
    }
  }

  async upload(
    user: AuthUser,
    type: VerificationSubjectType,
    subjectId: string,
    file: UploadedFileLike | undefined,
    dto: UploadDocumentDto,
    meta: { ip?: string; userAgent?: string } = {},
    now = new Date(),
  ) {
    this.requireStorage();
    const subject = await this.resolveOwned(user, type, subjectId);

    if (!isAllowedSlot(type, dto.docType)) {
      throw new BadRequestException(`docType ${dto.docType} does not apply to a ${type.toLowerCase()}`);
    }
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('file is required');
    }
    if (file.buffer.length > maxFileBytes()) {
      throw new PayloadTooLargeException(`file is larger than ${maxFileBytes()} bytes`);
    }
    const contentType = detectVerificationFileType(file.buffer);
    if (!contentType) {
      throw new BadRequestException('unsupported file type: only PDF, JPEG, PNG and WebP files are accepted');
    }

    let expiresAt: Date | null = null;
    if (dto.expiresAt) {
      expiresAt = new Date(dto.expiresAt);
      if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
        throw new BadRequestException('expiresAt must be a date in the future');
      }
    }

    const existing = await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId },
    });
    const replaced =
      dto.docType === 'OTHER' ? [] : existing.filter((d: any) => d.docType === dto.docType);
    if (replaced.some((d: any) => effectiveDocStatus(d, now) === 'ACCEPTED')) {
      throw new ConflictException('this document was already accepted and cannot be replaced');
    }
    if (existing.length - replaced.length >= MAX_DOCUMENTS_PER_SUBJECT) {
      throw new ConflictException('too many documents for this account');
    }

    const docId = randomUUID();
    const storageKey = buildDocumentKey(type, subjectId, docId);
    try {
      await this.storage.put(storageKey, file.buffer, { contentType });
    } catch (e) {
      throw this.mapStorageError(e);
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.verificationDocument.create({
          data: {
            id: docId,
            subjectType: type,
            subjectId,
            docType: dto.docType,
            status: 'PENDING_REVIEW',
            storageKey,
            contentType,
            sizeBytes: file.buffer.length,
            issuer: cleanText(dto.issuer, 200),
            referenceNumber: cleanText(dto.referenceNumber, 100),
            expiresAt,
            uploadedByUserId: user.sub,
          },
        });
        if (replaced.length) {
          await tx.verificationDocument.deleteMany({ where: { id: { in: replaced.map((d: any) => d.id) } } });
        }
        return row;
      });
    } catch (e) {
      await this.safeDelete(storageKey);
      throw e;
    }
    for (const old of replaced) await this.safeDelete((old as any).storageKey);

    await this.recomputeSubject(type, subjectId, now);
    await this.audit.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action: 'VERIFICATION_DOCUMENT_UPLOADED',
      targetType: 'VERIFICATION_DOCUMENT',
      targetId: docId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { subjectType: type, subjectId, docType: dto.docType, replaced: replaced.length },
    });
    return toDocView(created);
  }

  async removeOwn(
    user: AuthUser,
    type: VerificationSubjectType,
    subjectId: string,
    docId: string,
    meta: { ip?: string; userAgent?: string } = {},
  ) {
    this.requireStorage();
    await this.resolveOwned(user, type, subjectId);
    const doc: any = docId && docId.length <= 64
      ? await this.prisma.verificationDocument.findFirst({
          where: { id: docId, subjectType: type, subjectId },
        })
      : null;
    if (!doc) throw new NotFoundException('Document not found');
    if (doc.status !== 'PENDING_REVIEW' && doc.status !== 'REJECTED') {
      throw new ConflictException('only documents waiting for review or rejected can be removed');
    }
    await this.prisma.verificationDocument.delete({ where: { id: doc.id } });
    await this.safeDelete(doc.storageKey);
    await this.recomputeSubject(type, subjectId);
    await this.audit.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action: 'VERIFICATION_DOCUMENT_REMOVED',
      targetType: 'VERIFICATION_DOCUMENT',
      targetId: doc.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { subjectType: type, subjectId, docType: doc.docType },
    });
    return { removed: true };
  }

  /** Deletes every document row and object of a subject (call when a subject is deleted). */
  async deleteAllForSubject(type: VerificationSubjectType, subjectId: string): Promise<number> {
    const docs: any[] = await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId },
    });
    for (const d of docs) await this.safeDelete(d.storageKey);
    await this.prisma.verificationDocument.deleteMany({ where: { subjectType: type, subjectId } });
    return docs.length;
  }

  // ----- status maintenance --------------------------------------------------------------

  /** Re-derives and stores the subject's verificationStatus. Idempotent. Returns the new value. */
  async recomputeSubject(
    type: VerificationSubjectType,
    subjectId: string,
    now = new Date(),
  ): Promise<VerificationStatus> {
    const docs = await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId },
    });
    let parentOk = true;
    if (type === 'BRANCH' && BRANCH_INHERITS_FROM_PHARMACY) {
      const b: any = await this.prisma.branch.findUnique({
        where: { id: subjectId },
        select: { pharmacy: { select: { verificationStatus: true, status: true } } },
      });
      const p = b?.pharmacy;
      parentOk = !!p && (p.verificationStatus === 'VERIFIED' || p.status === 'APPROVED');
    }
    const next = deriveSubjectStatus(type, docs as any, now, { parentOk });

    const delegate: any =
      type === 'PHARMACY' ? this.prisma.pharmacy : type === 'HOSPITAL' ? this.prisma.hospital : this.prisma.branch;
    const current = await delegate.findUnique({ where: { id: subjectId }, select: { verificationStatus: true } });
    if (!current) return next;
    if (current.verificationStatus !== next) {
      await delegate.update({
        where: { id: subjectId },
        data: { verificationStatus: next, ...(next === 'REJECTED' ? {} : { verificationReason: null }) },
      });
    }
    if (type === 'PHARMACY') {
      const branches: any[] = await this.prisma.branch.findMany({
        where: { pharmacyId: subjectId },
        select: { id: true },
      });
      for (const b of branches) {
        const has = await this.prisma.verificationDocument.count({ where: { subjectType: 'BRANCH', subjectId: b.id } });
        if (has > 0) await this.recomputeSubject('BRANCH', b.id, now);
      }
    }
    return next;
  }

  // ----- helpers -------------------------------------------------------------------------

  mapStorageError(e: unknown): Error {
    if (e instanceof DocumentStorageNotConfiguredError) {
      return new ServiceUnavailableException('document storage is not configured');
    }
    if (e instanceof DocumentStorageUnavailableError) {
      return new ServiceUnavailableException('document storage is unavailable');
    }
    return e as Error;
  }

  async safeDelete(key: string) {
    try {
      await this.storage.delete(key);
    } catch (e) {
      this.logger.warn(`Could not delete a stored document object: ${(e as Error).name}`);
      reportSilentFailure('storage', 'verification-delete', e);
    }
  }
}

const SUBJECT_SELECT = {
  PHARMACY: { id: true, name: true, status: true, verificationStatus: true, verificationReason: true },
  HOSPITAL: { id: true, name: true, status: true, verificationStatus: true, verificationReason: true },
  BRANCH: { id: true, name: true, branchStatus: true, verificationStatus: true, verificationReason: true },
} as const;
