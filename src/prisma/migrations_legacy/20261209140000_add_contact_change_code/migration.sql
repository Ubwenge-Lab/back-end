-- Contact-change verification, separate from the auth email-verification code.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "contactChangeTarget" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "contactChangeCodeHash" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "contactChangeExpiry" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "contactChangeAttempts" INTEGER NOT NULL DEFAULT 0;
