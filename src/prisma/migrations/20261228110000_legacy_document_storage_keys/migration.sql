-- Additive only: nullable object keys for documents that move out of the database.
ALTER TABLE "hospitals" ADD COLUMN IF NOT EXISTS "rdbCertificateStorageKey" TEXT;
ALTER TABLE "hospitals" ADD COLUMN IF NOT EXISTS "pharmacyLicenseStorageKey" TEXT;
ALTER TABLE "hospitals" ADD COLUMN IF NOT EXISTS "businessRegistrationStorageKey" TEXT;
ALTER TABLE "pharmacies" ADD COLUMN IF NOT EXISTS "rdbCertificateStorageKey" TEXT;
ALTER TABLE "pharmacies" ADD COLUMN IF NOT EXISTS "pharmacyLicenseStorageKey" TEXT;
ALTER TABLE "pharmacies" ADD COLUMN IF NOT EXISTS "businessRegistrationStorageKey" TEXT;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "pharmacyLicenseStorageKey" TEXT;
ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "licenseUrlStorageKey" TEXT;
ALTER TABLE "prescriptions" ADD COLUMN IF NOT EXISTS "fileUrlStorageKey" TEXT;
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "prescriptionImageUrlStorageKey" TEXT;
ALTER TABLE "diagnostic_orders" ADD COLUMN IF NOT EXISTS "fileUrlStorageKey" TEXT;
ALTER TABLE "lab_result_revisions" ADD COLUMN IF NOT EXISTS "fileUrlStorageKey" TEXT;
ALTER TABLE "leave_requests" ADD COLUMN IF NOT EXISTS "attachmentUrlStorageKey" TEXT;
