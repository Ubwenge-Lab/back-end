-- Verification Phase 0. Additive only: new enums, new table, new nullable/defaulted columns, IF NOT EXISTS everywhere.

DO $$ BEGIN
  CREATE TYPE "VerificationSubjectType" AS ENUM ('PHARMACY', 'HOSPITAL', 'BRANCH');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "VerificationDocType" AS ENUM ('NCSA_DATA_PROTECTION_CERT', 'RDB_FULL_REGISTRATION', 'RDB_CERTIFICATE', 'OWNER_ID_OR_PASSPORT', 'SECTOR_LICENCE', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "VerificationDocStatus" AS ENUM ('PENDING_REVIEW', 'ACCEPTED', 'REJECTED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "VerificationStatus" AS ENUM ('UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "hospitals"
  ADD COLUMN IF NOT EXISTS "verificationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationReviewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "verificationReviewedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'UNVERIFIED';

ALTER TABLE "pharmacies"
  ADD COLUMN IF NOT EXISTS "verificationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationReviewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "verificationReviewedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'UNVERIFIED';

ALTER TABLE "branches"
  ADD COLUMN IF NOT EXISTS "verificationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationReviewedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "verificationReviewedByUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "verificationStatus" "VerificationStatus" NOT NULL DEFAULT 'UNVERIFIED';

CREATE TABLE IF NOT EXISTS "verification_documents" (
    "id" TEXT NOT NULL,
    "subjectType" "VerificationSubjectType" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "docType" "VerificationDocType" NOT NULL,
    "status" "VerificationDocStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "storageKey" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "issuer" TEXT,
    "referenceNumber" TEXT,
    "expiresAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "uploadedByUserId" TEXT NOT NULL,
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "verification_documents_storageKey_key" ON "verification_documents"("storageKey");
CREATE INDEX IF NOT EXISTS "verification_documents_subjectType_subjectId_idx" ON "verification_documents"("subjectType", "subjectId");
CREATE INDEX IF NOT EXISTS "verification_documents_status_createdAt_id_idx" ON "verification_documents"("status", "createdAt", "id");
CREATE INDEX IF NOT EXISTS "verification_documents_expiresAt_idx" ON "verification_documents"("expiresAt");
