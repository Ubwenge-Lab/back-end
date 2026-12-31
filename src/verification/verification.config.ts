import { VerificationDocType, VerificationSubjectType } from '@prisma/client';

/**
 * ONE place to change which documents a pharmacy / hospital / branch must provide.
 * A slot that is neither required nor optional for a subject type cannot be uploaded
 * for it (OTHER is always allowed and never required).
 */
export const REQUIRED_SLOTS: Record<VerificationSubjectType, VerificationDocType[]> = {
  PHARMACY: [
    VerificationDocType.RDB_FULL_REGISTRATION,
    VerificationDocType.SECTOR_LICENCE, // Rwanda FDA / pharmacy council / MOH licence
    VerificationDocType.OWNER_ID_OR_PASSPORT,
  ],
  HOSPITAL: [
    VerificationDocType.RDB_FULL_REGISTRATION,
    VerificationDocType.SECTOR_LICENCE, // MOH facility licence
    VerificationDocType.OWNER_ID_OR_PASSPORT,
  ],
  // A branch only needs its own licence; the other documents are inherited from the pharmacy.
  BRANCH: [VerificationDocType.SECTOR_LICENCE],
};

export const OPTIONAL_SLOTS: Record<VerificationSubjectType, VerificationDocType[]> = {
  PHARMACY: [VerificationDocType.NCSA_DATA_PROTECTION_CERT, VerificationDocType.RDB_CERTIFICATE],
  HOSPITAL: [VerificationDocType.NCSA_DATA_PROTECTION_CERT, VerificationDocType.RDB_CERTIFICATE],
  BRANCH: [],
};

/** A branch is only VERIFIED when its parent pharmacy is verified or already operating (grandfathered). */
export const BRANCH_INHERITS_FROM_PHARMACY = true;

/** Human labels for clients (English; the web helper may translate). */
export const SLOT_LABELS: Record<VerificationDocType, string> = {
  NCSA_DATA_PROTECTION_CERT: 'Data protection registration certificate (NCSA)',
  RDB_FULL_REGISTRATION: 'RDB full registration certificate',
  RDB_CERTIFICATE: 'RDB certificate',
  OWNER_ID_OR_PASSPORT: 'Owner national ID or passport',
  SECTOR_LICENCE: 'Sector licence (pharmacy: Rwanda FDA / pharmacy council / MOH; hospital: MOH facility licence)',
  OTHER: 'Other supporting document',
};

export function isRequiredSlot(subject: VerificationSubjectType, docType: VerificationDocType): boolean {
  return REQUIRED_SLOTS[subject].includes(docType);
}

export function isAllowedSlot(subject: VerificationSubjectType, docType: VerificationDocType): boolean {
  return (
    docType === VerificationDocType.OTHER ||
    REQUIRED_SLOTS[subject].includes(docType) ||
    OPTIONAL_SLOTS[subject].includes(docType)
  );
}

/** Required first, then optional, in config order. OTHER is not listed (it is free-form). */
export function slotsFor(subject: VerificationSubjectType) {
  return [
    ...REQUIRED_SLOTS[subject].map((docType) => ({ docType, required: true })),
    ...OPTIONAL_SLOTS[subject].map((docType) => ({ docType, required: false })),
  ];
}

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_URL_TTL_SECONDS = 300;

export function maxFileBytes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.VERIFICATION_MAX_FILE_BYTES);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_FILE_BYTES;
}

/** Signed-URL lifetime in seconds: default 5 minutes, clamped to 30 s .. 15 min. */
export function signedUrlTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.DOCUMENT_URL_TTL_SECONDS);
  const v = Number.isInteger(n) && n > 0 ? n : DEFAULT_URL_TTL_SECONDS;
  return Math.min(Math.max(v, 30), 900);
}

/** New approvals require VERIFIED only when ENFORCE_VERIFICATION_DOCS=true (default off). */
export function enforceVerificationDocs(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.ENFORCE_VERIFICATION_DOCS ?? '').trim().toLowerCase() === 'true';
}
