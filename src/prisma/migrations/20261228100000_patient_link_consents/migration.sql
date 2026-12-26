-- Additive only: one new table and one new notification type.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'PATIENT_CONSENT_REQUEST';

CREATE TABLE IF NOT EXISTS "patient_link_consents" (
    "id" TEXT NOT NULL,
    "patientId" TEXT NOT NULL,
    "hospitalId" TEXT NOT NULL,
    "requestedByUserId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "codeHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sendCount" INTEGER NOT NULL DEFAULT 1,
    "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "grantTokenHash" TEXT,
    "grantedAt" TIMESTAMP(3),
    "grantExpiresAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "patient_link_consents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "patient_link_consents_patientId_createdAt_idx" ON "patient_link_consents"("patientId", "createdAt");
CREATE INDEX IF NOT EXISTS "patient_link_consents_hospitalId_patientId_createdAt_idx" ON "patient_link_consents"("hospitalId", "patientId", "createdAt");
CREATE INDEX IF NOT EXISTS "patient_link_consents_requestedByUserId_createdAt_idx" ON "patient_link_consents"("requestedByUserId", "createdAt");
CREATE INDEX IF NOT EXISTS "patient_link_consents_grantTokenHash_idx" ON "patient_link_consents"("grantTokenHash");

ALTER TABLE "patient_link_consents" ADD CONSTRAINT "patient_link_consents_patientId_fkey" FOREIGN KEY ("patientId") REFERENCES "patients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "patient_link_consents" ADD CONSTRAINT "patient_link_consents_hospitalId_fkey" FOREIGN KEY ("hospitalId") REFERENCES "hospitals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
