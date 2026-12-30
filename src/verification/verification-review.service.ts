import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  VerificationDocStatus,
  VerificationStatus,
  VerificationSubjectType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ListPage, toListPage, ListPageParams } from '../common/utils/pagination';
import { AuthUser, cleanText, VerificationService } from './verification.service';
import { documentCompleteness, DocumentCompleteness, effectiveDocStatus } from './verification-status.util';
import { enforceVerificationDocs, signedUrlTtlSeconds } from './verification.config';
import { reportSilentFailure } from '../observability/silent-failure';

type Meta = { ip?: string; userAgent?: string };

const DOC_STATUSES: VerificationDocStatus[] = ['PENDING_REVIEW', 'ACCEPTED', 'REJECTED', 'EXPIRED'];
const SUBJECT_TYPES: VerificationSubjectType[] = ['PHARMACY', 'HOSPITAL', 'BRANCH'];

/** Reviewer view of a document: adds who uploaded/reviewed, never the storage key. */
export function toReviewView(d: any, subjectName: string | null, now = new Date()) {
  return {
    id: d.id as string,
    subjectType: d.subjectType as VerificationSubjectType,
    subjectId: d.subjectId as string,
    subjectName,
    docType: d.docType,
    status: effectiveDocStatus(d, now),
    contentType: d.contentType as string,
    sizeBytes: d.sizeBytes as number,
    issuer: (d.issuer ?? null) as string | null,
    referenceNumber: (d.referenceNumber ?? null) as string | null,
    expiresAt: (d.expiresAt ?? null) as Date | null,
    rejectionReason: (d.rejectionReason ?? null) as string | null,
    uploadedByUserId: d.uploadedByUserId as string,
    reviewedByUserId: (d.reviewedByUserId ?? null) as string | null,
    reviewedAt: (d.reviewedAt ?? null) as Date | null,
    createdAt: d.createdAt as Date,
  };
}

/** SUPER_ADMIN side of verification: queue, open, accept/reject, expiry. Callers must be SUPER_ADMIN. */
@Injectable()
export class VerificationReviewService {
  private readonly logger = new Logger(VerificationReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: VerificationService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ----- queue -------------------------------------------------------------------------

  parseFilters(status?: string, subjectType?: string) {
    let st: VerificationDocStatus | undefined = 'PENDING_REVIEW';
    if (status !== undefined && status !== '') {
      if (status.toUpperCase() === 'ALL') st = undefined;
      else if (DOC_STATUSES.includes(status as VerificationDocStatus)) st = status as VerificationDocStatus;
      else throw new BadRequestException(`status must be one of ${DOC_STATUSES.join(', ')} or ALL`);
    }
    let sub: VerificationSubjectType | undefined;
    if (subjectType !== undefined && subjectType !== '') {
      if (!SUBJECT_TYPES.includes(subjectType as VerificationSubjectType)) {
        throw new BadRequestException(`subjectType must be one of ${SUBJECT_TYPES.join(', ')}`);
      }
      sub = subjectType as VerificationSubjectType;
    }
    return { status: st, subjectType: sub };
  }

  /** Oldest first (a queue). Same cursor convention as the other list routes. */
  async queue(
    filters: { status?: VerificationDocStatus; subjectType?: VerificationSubjectType },
    page: ListPageParams,
  ): Promise<ListPage<ReturnType<typeof toReviewView>>> {
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.subjectType) where.subjectType = filters.subjectType;
    const [rows, total] = await Promise.all([
      this.prisma.verificationDocument.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: page.take + 1,
        ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
      }),
      this.prisma.verificationDocument.count({ where }),
    ]);
    const names = await this.subjectNames(rows as any[]);
    const now = new Date();
    const paged = toListPage(rows as any[], page.take, total);
    return {
      ...paged,
      items: paged.items.map((d) => toReviewView(d, names.get(`${d.subjectType}:${d.subjectId}`) ?? null, now)),
    };
  }

  private async subjectNames(docs: Array<{ subjectType: string; subjectId: string }>) {
    const out = new Map<string, string>();
    const ids = (t: string) => [...new Set(docs.filter((d) => d.subjectType === t).map((d) => d.subjectId))];
    const [ph, ho, br] = await Promise.all([
      ids('PHARMACY').length
        ? this.prisma.pharmacy.findMany({ where: { id: { in: ids('PHARMACY') } }, select: { id: true, name: true } })
        : [],
      ids('HOSPITAL').length
        ? this.prisma.hospital.findMany({ where: { id: { in: ids('HOSPITAL') } }, select: { id: true, name: true } })
        : [],
      ids('BRANCH').length
        ? this.prisma.branch.findMany({ where: { id: { in: ids('BRANCH') } }, select: { id: true, name: true } })
        : [],
    ]);
    for (const r of ph) out.set(`PHARMACY:${r.id}`, r.name);
    for (const r of ho) out.set(`HOSPITAL:${r.id}`, r.name);
    for (const r of br) out.set(`BRANCH:${r.id}`, r.name);
    return out;
  }

  /** Document completeness for many subjects of one type with a single query (queue screens). */
  async completenessFor(type: VerificationSubjectType, ids: string[], now = new Date()): Promise<Map<string, DocumentCompleteness>> {
    const out = new Map<string, DocumentCompleteness>();
    if (ids.length === 0) return out;
    const docs = (await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId: { in: ids } },
    })) as any[];
    for (const id of ids) {
      out.set(id, documentCompleteness(type, docs.filter((d) => d.subjectId === id), now));
    }
    return out;
  }

  /** Checklist of any subject for the review screen. */
  async subjectChecklist(type: VerificationSubjectType, id: string) {
    const row = await this.findSubject(type, id);
    const base = await this.verification.checklist(type, row);
    const docs = await this.prisma.verificationDocument.findMany({
      where: { subjectType: type, subjectId: id },
      orderBy: { createdAt: 'asc' },
    });
    return {
      ...base,
      completeness: documentCompleteness(type, docs as any[]),
      documents: (docs as any[]).map((d) => toReviewView(d, row.name)),
    };
  }

  async findSubject(type: VerificationSubjectType, id: string): Promise<any> {
    if (!id || id.length > 64) throw new NotFoundException('Verification subject not found');
    const row: any =
      type === 'PHARMACY'
        ? await this.prisma.pharmacy.findUnique({ where: { id } })
        : type === 'HOSPITAL'
          ? await this.prisma.hospital.findUnique({ where: { id } })
          : await this.prisma.branch.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Verification subject not found');
    return row;
  }

  // ----- open (signed URL) -------------------------------------------------------------

  async open(user: AuthUser, docId: string, meta: Meta = {}) {
    this.verification.requireStorage();
    const doc: any = await this.getDoc(docId);
    let signed;
    try {
      signed = await this.verification.storage.getSignedUrl(doc.storageKey, {
        ttlSeconds: signedUrlTtlSeconds(),
        contentType: doc.contentType,
      });
    } catch (e) {
      throw this.verification.mapStorageError(e);
    }
    await this.audit.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action: 'VERIFICATION_DOCUMENT_OPENED',
      targetType: 'VERIFICATION_DOCUMENT',
      targetId: doc.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { subjectType: doc.subjectType, subjectId: doc.subjectId, docType: doc.docType },
    });
    return { url: signed.url, expiresAt: signed.expiresAt, contentType: doc.contentType as string };
  }

  private async getDoc(docId: string) {
    const doc = docId && docId.length <= 64 ? await this.prisma.verificationDocument.findUnique({ where: { id: docId } }) : null;
    if (!doc) throw new NotFoundException('Document not found');
    return doc;
  }

  // ----- accept / reject a document ----------------------------------------------------

  async accept(
    user: AuthUser,
    docId: string,
    dto: { expiresAt?: string; issuer?: string; referenceNumber?: string },
    meta: Meta = {},
    now = new Date(),
  ) {
    const doc: any = await this.getDoc(docId);
    let expiresAt: Date | null = doc.expiresAt ?? null;
    if (dto.expiresAt) {
      expiresAt = new Date(dto.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) throw new BadRequestException('expiresAt is not a valid date');
    }
    if (expiresAt && expiresAt.getTime() <= now.getTime()) {
      throw new BadRequestException('the document is already expired; ask the applicant for a current one');
    }
    return this.applyReview(user, doc, 'ACCEPTED', {
      expiresAt,
      issuer: dto.issuer !== undefined ? cleanText(dto.issuer, 200) : doc.issuer,
      referenceNumber: dto.referenceNumber !== undefined ? cleanText(dto.referenceNumber, 100) : doc.referenceNumber,
      rejectionReason: null,
    }, meta, now);
  }

  async reject(user: AuthUser, docId: string, reason: string, meta: Meta = {}, now = new Date()) {
    const clean = cleanText(reason, 500);
    if (!clean) throw new BadRequestException('a rejection reason is required');
    const doc: any = await this.getDoc(docId);
    return this.applyReview(user, doc, 'REJECTED', { rejectionReason: clean }, meta, now);
  }

  private async applyReview(
    user: AuthUser,
    doc: any,
    status: 'ACCEPTED' | 'REJECTED',
    extra: Record<string, unknown>,
    meta: Meta,
    now: Date,
  ) {
    const updated: any = await this.prisma.verificationDocument.update({
      where: { id: doc.id },
      data: { status, reviewedByUserId: user.sub, reviewedAt: now, ...extra },
    });
    const before = await this.currentStatus(doc.subjectType, doc.subjectId);
    const after = await this.verification.recomputeSubject(doc.subjectType, doc.subjectId, now);
    await this.stamp(doc.subjectType, doc.subjectId, user.sub, now);
    await this.audit.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action: status === 'ACCEPTED' ? 'VERIFICATION_DOCUMENT_ACCEPTED' : 'VERIFICATION_DOCUMENT_REJECTED',
      targetType: 'VERIFICATION_DOCUMENT',
      targetId: doc.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { subjectType: doc.subjectType, subjectId: doc.subjectId, docType: doc.docType, subjectStatus: after },
    });
    await this.notifyApplicant(doc.subjectType, doc.subjectId, 'Verification update', 'One of your verification documents was reviewed. Open the verification page to see the result.');
    if (after === 'VERIFIED' && before !== 'VERIFIED') {
      await this.notifyApplicant(doc.subjectType, doc.subjectId, 'Verification complete', 'Your account is now verified.');
    }
    const name = (await this.subjectNames([doc])).get(`${doc.subjectType}:${doc.subjectId}`) ?? null;
    return toReviewView(updated, name, now);
  }

  private async currentStatus(type: VerificationSubjectType, id: string): Promise<VerificationStatus | null> {
    const row: any = await this.findSubject(type, id).catch(() => null);
    return row?.verificationStatus ?? null;
  }

  /** Records who last reviewed the subject and when. */
  async stamp(type: VerificationSubjectType, id: string, userId: string, now = new Date()) {
    const delegate: any =
      type === 'PHARMACY' ? this.prisma.pharmacy : type === 'HOSPITAL' ? this.prisma.hospital : this.prisma.branch;
    try {
      await delegate.update({
        where: { id },
        data: { verificationReviewedAt: now, verificationReviewedByUserId: userId },
      });
    } catch (e) {
      this.logger.warn(`Could not stamp verification review: ${(e as Error).name}`);
    }
  }

  // ----- approval gate -----------------------------------------------------------------

  /**
   * Called before a NEW approval. With ENFORCE_VERIFICATION_DOCS=true the subject must be
   * VERIFIED (re-derived now, so an expired document blocks it). Subjects that are already
   * operating are grandfathered and never re-checked.
   */
  async assertCanApprove(type: VerificationSubjectType, id: string, now = new Date()) {
    if (!enforceVerificationDocs()) return;
    const row = await this.findSubject(type, id);
    const operating = type === 'BRANCH' ? row.branchStatus : row.status;
    if (operating === 'APPROVED') return;
    const status = await this.verification.recomputeSubject(type, id, now);
    if (status !== 'VERIFIED') {
      throw new ConflictException(
        `verification documents are not complete: the account is ${status} and must be VERIFIED before approval`,
      );
    }
  }

  async auditSubject(
    user: AuthUser,
    action: string,
    type: VerificationSubjectType,
    id: string,
    meta: Meta,
    extra: Record<string, unknown> = {},
  ) {
    await this.audit.log({
      actorId: user.sub,
      actorRole: user.role,
      actorEmail: user.email,
      action,
      targetType: type,
      targetId: id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { subjectType: type, ...extra },
    });
  }

  // ----- notifications -----------------------------------------------------------------

  /** Generic text only: no document names, reasons or file details. Never throws. */
  async notifyApplicant(type: VerificationSubjectType, id: string, title: string, message: string) {
    try {
      const row: any = await this.findSubject(type, id);
      const userId = type === 'BRANCH' ? row.managerId : row.userId;
      if (!userId) return;
      await this.notifications.create({ userId, type: 'VERIFICATION_UPDATE', title, message });
    } catch (e) {
      this.logger.warn(`Verification notification failed: ${(e as Error).name}`);
      reportSilentFailure('notification', 'verification-review', e);
    }
  }

  // ----- expiry ------------------------------------------------------------------------

  /** Marks ACCEPTED documents past expiresAt as EXPIRED and recomputes their subjects. Idempotent. */
  async sweepExpired(now = new Date()): Promise<{ documents: number; subjects: number }> {
    const due: any[] = await this.prisma.verificationDocument.findMany({
      where: { status: 'ACCEPTED', expiresAt: { lte: now } },
    });
    if (!due.length) return { documents: 0, subjects: 0 };
    await this.prisma.verificationDocument.updateMany({
      where: { id: { in: due.map((d) => d.id) } },
      data: { status: 'EXPIRED' },
    });
    const subjects = new Map<string, { type: VerificationSubjectType; id: string }>();
    for (const d of due) subjects.set(`${d.subjectType}:${d.subjectId}`, { type: d.subjectType, id: d.subjectId });
    for (const s of subjects.values()) {
      await this.verification.recomputeSubject(s.type, s.id, now);
      await this.notifyApplicant(s.type, s.id, 'Verification update', 'A verification document has expired. Open the verification page to upload a new one.');
    }
    this.logger.log(`Verification expiry sweep: ${due.length} document(s), ${subjects.size} account(s)`);
    return { documents: due.length, subjects: subjects.size };
  }
}
