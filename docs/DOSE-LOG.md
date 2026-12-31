# Dose log (medicine reminder history)

A small log for the patient's own on-device medicine reminders. The reminders
themselves stay on the phone; the server only remembers that a dose was taken
or skipped, so the history survives a lost phone and can be exported or erased.

## What is stored (and why)

Table `dose_events`, one row per dose slot:

| Column | Why |
| --- | --- |
| `userId` | Owner scoping, export and erasure. Foreign key to `users`, `ON DELETE CASCADE`. |
| `reminderId` | Opaque UUID the app generates for a reminder. It names no medicine; the server cannot tell what it is for. Lets the app match events to its own schedule. |
| `scheduledAt` | The time the dose was due. |
| `status` | `TAKEN` or `SKIPPED`. |
| `recordedAt` | When the person tapped the button (the app sends the tap time for offline retries). |

Not stored, by design: medicine names, doses, notes or any free text. The
request validator rejects unknown fields, so a client cannot add them.
There is no audit-log entry per dose (volume, and the row itself is the record).

Even without names, "a person takes something at 06:00 and 18:00" is
health-related data and is treated as such: linked to the account, included
in `GET /patients/me/export` (`doseEvents`), removed by `DELETE /patients/me`
and by the cascade if the user row is ever hard-deleted.

## API (PATIENT role only, owner scoped)

- `POST /dose-events` body `{ reminderId (uuid), scheduledAt (ISO), status, recordedAt? }`.
  Idempotent upsert on `(userId, reminderId, scheduledAt)`: a retry returns the same
  row; a different status overwrites. `scheduledAt` must be within 60 days back and
  1 day ahead; `recordedAt` cannot be in the future. 60 requests/minute.
- `GET /dose-events?from&to&limit&cursor`: newest first, `from` inclusive, `to`
  exclusive, range at most 62 days, plain array with `X-Total-Count` and
  `X-Next-Cursor` (default 100, max 200). 30/minute.
- `GET /dose-events/summary?date=YYYY-MM-DD&period=day|week`: counts of `taken` and
  `skipped` plus per-day buckets (Kigali calendar days; a week is 7 days starting
  at `date`). It returns only what is stored: how many doses were *due* comes from
  the app's own schedule.

Before the migration `20261231100000_dose_events` is applied every endpoint
answers `404 Dose log is not available yet`; export returns `doseEvents: []` and
account deletion is unaffected. Clients treat the 404 as "keep local only".

## Retention

Dose events are kept 12 months, then purged (owner decision). The daily job
`dose-event-purge` (03:30 UTC, `src/dose-events/dose-event-purge.cron.ts`) deletes rows whose
`scheduledAt` is older than `DOSE_EVENT_RETENTION_DAYS` (default 365, minimum 30; a lower or invalid
value falls back to 365 so a typo cannot wipe recent history). It deletes 1000 rows per batch, at most
200 batches per run, so a large table never holds a long lock; the next run continues. It is idempotent
(safe with several instances), logs one line with the deleted count only (no user ids), reports a
failure once per run to Sentry (`area:job`, `operation:dose-event-purge`) and does nothing, with a quiet
warning, if the `dose_events` table does not exist yet.

| Env var | Default | Meaning |
|---|---|---|
| `DOSE_EVENT_RETENTION_DAYS` | `365` | Age in days after which events are deleted (min 30). |
| `DOSE_EVENT_PURGE_ENABLED` | on | `false` disables the job (no database access). |
| `DOSE_EVENT_PURGE_CRON` | `30 3 * * *` | Cron expression (server time, normally UTC). |

To change the retention, set `DOSE_EVENT_RETENTION_DAYS` and restart. Privacy note: the data is
minimal (user id, reminder id, scheduled time, status, recorded time), is exported and erased with the
account, and is no longer held beyond the retention window. Patients should be told "kept 12 months".

## Owner items


- Run `prisma migrate deploy` on each environment (additive: one enum, one table, two indexes, one foreign key).
