-- Replace the minimal "staff_leaves" module (added in 20260823100000_add_staff_leave)
-- with the full leave-request / leave-balance system covering all leave
-- categories recognised under Rwanda's labour law and the
-- staff -> branch manager -> pharmacy owner approval hierarchy.

-- AlterEnum: add the remaining Rwanda labour-law leave categories
ALTER TYPE "LeaveType" ADD VALUE IF NOT EXISTS 'MATERNITY';
ALTER TYPE "LeaveType" ADD VALUE IF NOT EXISTS 'PATERNITY';
ALTER TYPE "LeaveType" ADD VALUE IF NOT EXISTS 'CIRCUMSTANTIAL';
ALTER TYPE "LeaveType" ADD VALUE IF NOT EXISTS 'MARRIAGE';

-- AlterEnum: allow requesters to cancel their own pending leave request
ALTER TYPE "LeaveStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

-- CreateTable
CREATE TABLE IF NOT EXISTS "leave_requests" (
    "id" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "requesterRole" "UserRole" NOT NULL,
    "branchId" TEXT,
    "pharmacyId" TEXT NOT NULL,
    "leaveType" "LeaveType" NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3) NOT NULL,
    "totalDays" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "attachmentUrl" TEXT,
    "status" "LeaveStatus" NOT NULL DEFAULT 'PENDING',
    "reviewerId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "leave_balances" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "leaveType" "LeaveType" NOT NULL DEFAULT 'ANNUAL',
    "allocatedDays" DOUBLE PRECISION NOT NULL,
    "usedDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "setById" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_balances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "leave_requests_requesterId_idx" ON "leave_requests"("requesterId");
CREATE INDEX IF NOT EXISTS "leave_requests_branchId_idx" ON "leave_requests"("branchId");
CREATE INDEX IF NOT EXISTS "leave_requests_pharmacyId_idx" ON "leave_requests"("pharmacyId");
CREATE INDEX IF NOT EXISTS "leave_requests_status_idx" ON "leave_requests"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "leave_balances_userId_idx" ON "leave_balances"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "leave_balances_userId_year_leaveType_key" ON "leave_balances"("userId", "year", "leaveType");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_requests_requesterId_fkey') THEN
    ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_requests_reviewerId_fkey') THEN
    ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_requests_branchId_fkey') THEN
    ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_balances_userId_fkey') THEN
    ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leave_balances_setById_fkey') THEN
    ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_setById_fkey" FOREIGN KEY ("setById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill: carry every request from the old "staff_leaves" table into
-- "leave_requests" BEFORE the old table is dropped. Only runs if the old
-- table still exists; ids are preserved and ON CONFLICT makes it re-runnable.
-- Only enum values that already existed in 20260823100000 are used here
-- (new enum values cannot be used in the transaction that adds them).
DO $$ BEGIN
  IF to_regclass('public.staff_leaves') IS NOT NULL THEN
    INSERT INTO "leave_requests" (
      "id", "requesterId", "requesterRole", "branchId", "pharmacyId",
      "leaveType", "startDate", "endDate", "totalDays", "reason",
      "status", "reviewerId", "reviewedAt", "rejectionReason",
      "createdAt", "updatedAt"
    )
    SELECT
      sl."id",
      st."userId",
      u."role",
      sl."branchId",
      b."pharmacyId",
      sl."type",
      sl."startDate",
      sl."endDate",
      -- inclusive Mon-Fri working days between start and end dates
      GREATEST((
        SELECT COUNT(*) FROM generate_series(sl."startDate"::date, sl."endDate"::date, interval '1 day') AS d
        WHERE EXTRACT(ISODOW FROM d) < 6
      ), 0)::double precision,
      COALESCE(sl."reason", ''),
      sl."status",
      rv."userId",
      sl."reviewedAt",
      CASE WHEN sl."status" = 'REJECTED' THEN sl."reviewNote" END,
      sl."createdAt",
      sl."updatedAt"
    FROM "staff_leaves" sl
    JOIN "staff" st ON st."id" = sl."staffId"
    JOIN "users" u ON u."id" = st."userId"
    JOIN "branches" b ON b."id" = sl."branchId"
    LEFT JOIN "staff" rv ON rv."id" = sl."reviewedBy"
    ON CONFLICT ("id") DO NOTHING;

    -- Data is now copied; the legacy table is superseded by leave_requests.
    DROP TABLE "staff_leaves";
  END IF;
END $$;
