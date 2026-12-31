-- System-admin maintenance API. Additive only: one new table and three indexes (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS "job_runs" (
    "id" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "ok" BOOLEAN,
    "errorMessage" TEXT,

    CONSTRAINT "job_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "job_runs_jobName_startedAt_idx" ON "job_runs"("jobName", "startedAt" DESC);
CREATE INDEX IF NOT EXISTS "job_runs_startedAt_idx" ON "job_runs"("startedAt");
CREATE INDEX IF NOT EXISTS "orders_createdAt_idx" ON "orders"("createdAt");
CREATE INDEX IF NOT EXISTS "appointments_createdAt_idx" ON "appointments"("createdAt");
CREATE INDEX IF NOT EXISTS "AuditLog_correlationId_idx" ON "AuditLog"("correlationId");
