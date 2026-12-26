-- Additive only: a new notification type for "your doctor sent you a prescription".
ALTER TYPE "NotificationType" ADD VALUE 'PRESCRIPTION_READY';
-- Additive only: nullable deep-link id (no FK, so removing a prescription never touches notifications).
ALTER TABLE "notifications" ADD COLUMN "prescriptionId" TEXT;
