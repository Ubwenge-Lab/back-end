-- Daybreak H: session revocation. Tokens carry the version they were issued
-- under; bumping it invalidates every outstanding access and refresh token.
-- Additive with a default: existing users/tokens keep working (missing claim = 0).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;
