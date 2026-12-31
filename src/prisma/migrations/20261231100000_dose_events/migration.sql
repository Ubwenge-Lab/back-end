-- Additive only: privacy-minimal dose log (no medicine names, doses or free text).
DO $$ BEGIN
  CREATE TYPE "DoseEventStatus" AS ENUM ('TAKEN', 'SKIPPED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "dose_events" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reminderId" VARCHAR(36) NOT NULL,
    "scheduledAt" TIMESTAMP(3) NOT NULL,
    "status" "DoseEventStatus" NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "dose_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "dose_events_userId_reminderId_scheduledAt_key" ON "dose_events"("userId", "reminderId", "scheduledAt");
CREATE INDEX IF NOT EXISTS "dose_events_userId_scheduledAt_idx" ON "dose_events"("userId", "scheduledAt");

DO $$ BEGIN
  ALTER TABLE "dose_events" ADD CONSTRAINT "dose_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
