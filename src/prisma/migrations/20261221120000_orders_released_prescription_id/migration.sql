-- Additive only: audit column for the prescription an order released when it
-- was cancelled before dispensing (orders.prescriptionId is unique, so the
-- live link is nulled to let the patient reorder). No FK, no data rewrite.
ALTER TABLE "orders" ADD COLUMN "releasedPrescriptionId" TEXT;
