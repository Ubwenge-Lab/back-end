# Database migrations

Deploy-only: apply with `npx prisma migrate deploy`. Never run `migrate dev` or `db push` against a shared or real database.

## History

On 14 Dec 2026 the 36 earlier migrations were replaced by one baseline, `src/prisma/migrations/20260101000000_baseline`.
Reason: the old chain could not build an empty database (no migration ever created the `DiagnosticStatus` enum or the
`diagnostic_orders` table; development databases had been created with `db push`), so staging and CI could not be built from the files.
The old files are kept for reference in `src/prisma/migrations_legacy/` and are not used by Prisma.

The baseline = the schema generated from `schema.prisma`, plus what the schema cannot express:
the two materialized views (`mv_financial_aging`, `mv_department_daily_metrics`) and the `beds_status_occupied_consistency_check` constraint.

## New, empty database (staging, CI, a new laptop)

```bash
npx prisma migrate deploy
```

## Existing database that already has the tables (Supabase, Neon, your local DB built before 14 Dec)

Run once, then deploy as usual. Without this step `migrate deploy` stops with `P3005` and changes nothing.

```bash
npx prisma migrate resolve --applied 20260101000000_baseline
npx prisma migrate deploy        # "No pending migrations"
```

A database built with `db push` has no materialized views and no beds constraint. To add them, run the "Part 2" block at the bottom of the baseline `migration.sql` by hand (it is plain SQL).
A database built from the old chain already has them.

## Adding a migration

1. Change `schema.prisma`.
2. `npx prisma migrate dev --create-only --name what_changed` against a **local throwaway** database, review the SQL, make it safe to run twice where practical, commit it.
3. CI applies all migrations to an empty database and fails if the result differs from `schema.prisma` (`prisma migrate diff --exit-code`).
