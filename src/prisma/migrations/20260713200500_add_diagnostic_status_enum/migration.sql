-- Repair: 20260713200600 alters "DiagnosticStatus" but no migration ever creates
-- it, so a fresh database cannot be built and `migrate deploy` stops here.
-- This creates the base type (the following migration adds COLLECTED, IN_PROGRESS
-- and REJECTED). Guarded so an existing database is unaffected.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DiagnosticStatus') THEN
    CREATE TYPE "DiagnosticStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'CANCELLED');
  END IF;
END
$$;
