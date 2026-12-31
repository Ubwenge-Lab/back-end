-- Additive only: optional structured payload for notifications (e.g. hospitalName on consent requests).
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "data" JSONB;
