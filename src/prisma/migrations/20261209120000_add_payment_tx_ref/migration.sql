-- Daybreak C3: server-generated provider reference, stored before the charge so
-- a provider transaction can be bound to exactly one local payment.
-- Additive and nullable: existing rows are unaffected.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "txRef" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "payments_txRef_key" ON "payments"("txRef");
