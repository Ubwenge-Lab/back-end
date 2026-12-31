-- Additive only: one-row marker that records whether appointments.date is WALL_AS_UTC or TRUE_UTC.
-- No row = WALL_AS_UTC (today's data). The re-date script is the only writer.
CREATE TABLE IF NOT EXISTS "appointment_time_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "mode" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rowsMoved" INTEGER NOT NULL DEFAULT 0,
    "history" JSONB NOT NULL DEFAULT '[]',
    CONSTRAINT "appointment_time_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "appointment_time_state_single_row" CHECK ("id" = 1)
);
