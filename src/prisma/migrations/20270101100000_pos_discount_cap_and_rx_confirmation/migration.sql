-- Additive only: per-pharmacy POS discount cap, discount audit fields and Rx clearance fields on POS sales.
ALTER TABLE "pharmacies" ADD COLUMN IF NOT EXISTS "posDiscountCapPercent" DECIMAL(5,2) NOT NULL DEFAULT 10;

ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "discountPercent" DECIMAL(5,2);
ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "discountReason" TEXT;
ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "discountApprovedById" TEXT;
ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "rxBasis" TEXT;
ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "rxConfirmedById" TEXT;
