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

## Owner items

- **Retention (decision needed).** Nothing expires today. Options: keep until the
  account is deleted (current), or purge rows older than N days with a
  maintenance job (for example 12 months). The write window already refuses
  slots older than 60 days, so a purge would not affect new data.
- Run `prisma migrate deploy` on each environment (additive: one enum, one table, two indexes, one foreign key).
