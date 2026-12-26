import {
  VerificationDocStatus,
  VerificationDocType,
  VerificationStatus,
  VerificationSubjectType,
} from '@prisma/client';
import { REQUIRED_SLOTS } from './verification.config';

export interface DocLike {
  docType: VerificationDocType;
  status: VerificationDocStatus;
  expiresAt: Date | null;
  createdAt: Date;
}

/** A document's status as of `now`: an ACCEPTED document past its expiry counts as EXPIRED. */
export function effectiveDocStatus(doc: Pick<DocLike, 'status' | 'expiresAt'>, now: Date): VerificationDocStatus {
  if (doc.status === 'ACCEPTED' && doc.expiresAt && doc.expiresAt.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return doc.status;
}

/** The newest document of a slot (an applicant normally has exactly one per slot). */
export function latestPerSlot<T extends DocLike>(docs: T[]): Map<VerificationDocType, T> {
  const out = new Map<VerificationDocType, T>();
  for (const d of docs) {
    if (d.docType === 'OTHER') continue;
    const prev = out.get(d.docType);
    if (!prev || d.createdAt.getTime() > prev.createdAt.getTime()) out.set(d.docType, d);
  }
  return out;
}

/**
 * Subject-level status derived from its documents.
 * VERIFIED only when every required slot has an ACCEPTED, unexpired document (and, for a
 * branch, the parent pharmacy is verified or already operating: `parentOk`).
 * Order of precedence otherwise: EXPIRED, REJECTED, PENDING_REVIEW, UNVERIFIED.
 */
export function deriveSubjectStatus(
  subjectType: VerificationSubjectType,
  docs: DocLike[],
  now: Date,
  opts: { parentOk?: boolean } = {},
): VerificationStatus {
  const parentOk = opts.parentOk ?? true;
  const latest = latestPerSlot(docs);
  const required = REQUIRED_SLOTS[subjectType];
  const eff = required.map((t) => {
    const d = latest.get(t);
    return d ? effectiveDocStatus(d, now) : null;
  });

  const allAccepted = required.length > 0 && eff.every((s) => s === 'ACCEPTED');
  if (allAccepted && parentOk) return 'VERIFIED';
  if (eff.some((s) => s === 'EXPIRED')) return 'EXPIRED';
  if (eff.some((s) => s === 'REJECTED')) return 'REJECTED';
  const anyPending = docs.some((d) => effectiveDocStatus(d, now) === 'PENDING_REVIEW');
  if (anyPending || (allAccepted && !parentOk)) return 'PENDING_REVIEW';
  return 'UNVERIFIED';
}

export interface DocumentCompleteness {
  requiredTotal: number;
  requiredAccepted: number;
  /** Required slots with no document at all. */
  missing: VerificationDocType[];
  /** Required slots with a document waiting for review. */
  pendingReview: VerificationDocType[];
  /** Required slots whose document was rejected or has expired. */
  rejectedOrExpired: VerificationDocType[];
  complete: boolean;
}

/** Required slots accepted vs missing, for the super admin's queue. Ids and slot names only. */
export function documentCompleteness(
  subject: VerificationSubjectType,
  docs: DocLike[],
  now: Date = new Date(),
): DocumentCompleteness {
  const latest = latestPerSlot(docs);
  const required = REQUIRED_SLOTS[subject];
  const out: DocumentCompleteness = {
    requiredTotal: required.length,
    requiredAccepted: 0,
    missing: [],
    pendingReview: [],
    rejectedOrExpired: [],
    complete: false,
  };
  for (const slot of required) {
    const d = latest.get(slot);
    if (!d) {
      out.missing.push(slot);
      continue;
    }
    const st = effectiveDocStatus(d, now);
    if (st === 'ACCEPTED') out.requiredAccepted += 1;
    else if (st === 'PENDING_REVIEW') out.pendingReview.push(slot);
    else out.rejectedOrExpired.push(slot);
  }
  out.complete = out.requiredAccepted === out.requiredTotal;
  return out;
}
