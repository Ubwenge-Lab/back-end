-- Additive only: optional doctor-written instructions per prescription line.
ALTER TABLE "prescription_medications" ADD COLUMN "instructions" TEXT;
