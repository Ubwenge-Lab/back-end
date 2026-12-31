# Time zone: Kigali time

The platform works in **Kigali time** (`Africa/Kigali`, UTC+2, no daylight saving). Doctor schedules, slots and everything people read (reminders, notifications, emails, quiet hours) are Kigali wall clock. One shared util does the conversions: `src/common/time/kigali.ts` (`toKigaliParts`, `fromKigaliWallClock`, `formatKigali`, `formatKigaliDateTime`, `kigaliDayBounds`, `toKigaliIso`, `appointmentInstant`, ...). It is plain arithmetic, so it does not depend on the server's time zone.

## How a time travels

| Step | What it is |
|---|---|
| Doctor schedule (`doctor_schedules.startTime/endTime`, `dayOfWeek`) | `HH:mm` strings = Kigali wall clock |
| `GET /doctors/:id/slots?date=YYYY-MM-DD` | the Kigali calendar day; slots are `HH:mm` Kigali. Response adds `timeZone: "Africa/Kigali"`, `utcOffset: "+02:00"` |
| `POST /appointments/book` `date` | see below |
| Storage `appointments.date` | see "Storage modes" |
| Appointment responses | `date` unchanged, plus additive `timeZone`, `startsAt` (real UTC instant, ISO `Z`), `localDate` (`YYYY-MM-DD`), `localTime` (`HH:mm`, Kigali) |
| Reminders, join window, "already started?" check, e-mail text, `.ics` | computed from the **real instant**, shown in Kigali time with the label "Kigali time" / "heure de Kigali" / "isaha ya Kigali" (rw is best effort, needs native review) |
| Notification quiet hours | Kigali time (they were UTC before; the feature had no users yet) |

## Booking input (`date`)

- `2026-05-20T09:00:00+02:00` or `2026-05-20T09:00` (no offset) = the 09:00 Kigali slot. **Preferred**: the same in both storage modes.
- `2026-05-20T09:00:00.000Z` = legacy form still sent by installed betas (mobile beta.7 and older send the slot digits with `Z`). It books the 09:00 slot in both modes (in `TRUE_UTC` the digits are converted too). `+00:00` counts as `Z`. `APPOINTMENT_Z_BOOKING=INSTANT` reads `Z` as a real instant instead.
- Any other offset is converted to the real instant, then to the slot.

## Storage modes (`APPOINTMENT_TIME_MODE`)

Existing data and the current clients use **`WALL_AS_UTC`** (default): the column holds the Kigali wall clock written as if it were UTC (09:00 Kigali is stored `09:00Z`, the real instant is `07:00Z`). That is why clients that print the UTC digits show the right clock time. It is also why server features that need the real instant (reminders, join window) were 2 hours off before this change; they now convert with `appointmentInstant()`.

**`TRUE_UTC`**: the column holds the real instant (09:00 Kigali = `07:00Z`), `date` in responses is a true ISO instant and any client can format it for Kigali.

Nothing changes for clients until the owner flips the mode. Nothing was run against a shared database.

### Routes that carry the time fields

Every one keeps all its existing fields; `timeZone`, `startsAt`, `localDate`, `localTime` are added (same helper everywhere, `withAppointmentTime` / `appointmentTimeFields` in `src/common/time/kigali.ts`). Clients must read these, not the digits of `date`.

| Route | Where the fields are |
|---|---|
| `POST /appointments/book`, receptionist booking | `appointment` |
| `GET /appointments`, `GET /appointments/:id` | each appointment (plus `telemedicine` for ONLINE) |
| `PATCH /appointments/:id/status`, `PATCH /appointments/:id/cancel`, `PUT /appointments/:id/check-in`, triage (`POST /appointments/:id/triage`) | the returned appointment |
| `GET /appointments/:id/patient-chart` | new `appointment: { id, date, status, type, ...fields }` block |
| `GET /appointments/:id/telemedicine-room` | top level (next to `window`) |
| `GET /hospitals/:id/receptionist/appointments` | each item (`scheduledAt` stays) |
| `PATCH /hospitals/:id/receptionist/appointments/:appointmentId` | the returned appointment |
| `GET /hospitals/:id/receptionist/queue`, `GET /hospitals/:id/receptionist/dashboard` (queue and `todayAppointments`) | each item |
| `GET /patients/:mrn/medical-history` and `GET /patients/me/export` | each appointment |
| Diagnostic orders list, lab-order list | nested `appointment` |
| Hospital invoices (list, detail, pay) | nested `appointment` |
| Referral export payload | each `clinicalHistory.appointments[]` |
| CSV exports (appointments, revenue) | three appended columns: starts-at UTC, local date, local time (Kigali) |

Not routes with a time of their own (counts only): doctor, nurse and receptionist dashboard statistics. They now count "today" as the Kigali day in either mode (they used the server's UTC day, which is wrong in `TRUE_UTC` around midnight). The receptionist day list and queue use the same Kigali-day window in either mode, and a receptionist reschedule (`scheduledAt`) follows the booking rules (`+02:00` / no offset = Kigali slot, `Z` = legacy).

### Checklist before the flip

1. Web #281 merged (done): sends `+02:00`, reads the new fields.
2. Mobile beta.8 (done): sends `+02:00` when the slots reply has `utcOffset`, reads `startsAt`/`localDate`/`localTime`.
3. This back-end change deployed (every route above carries the fields).
4. Maintenance window with the re-date script (runbook below).

Anything still printing the UTC digits of `date` shows times 2 h early after the flip. A bare `...Z` slot still books the right slot (see above). For old betas set `APPOINTMENT_LEGACY_DATE_FIELD=true` (keeps serving `date` as the wall clock labelled Z) until they are updated. Full runbook, tool, and readiness table: `docs/TIMEZONE-SWITCH.md` (it supersedes the runbook below).

### Rehearsal (scratch database, 26 Dec)

Real Postgres 5433 in the `evuze-pg` container, a throw-away database (created, migrated with `migrate deploy`, dropped afterwards). The repeatable test is `src/appointments/appointment-time-flip.pg.spec.ts` (skipped unless `TIME_FLIP_PG_SPEC_URL` points at a scratch DB on localhost). It seeds three appointments for one Tuesday (09:00, 10:30 ONLINE, 00:30 Kigali; the last one is on the previous UTC day once re-dated), then:

1. Observes, in `WALL_AS_UTC`: receptionist day list, slots, reminder window (H1), telemedicine window.
2. `redate-appointments.ts` dry run: nothing changes. `--apply` with a wrong `--confirm-host`: refused, nothing changes. `--apply --confirm-host=localhost`: every stored date moved by exactly -2 h.
3. Switches the mode to `TRUE_UTC` and observes again: the lists, slot list, reminders and telemedicine window are identical to step 1 (same ids, same `startsAt`, `localDate`, `localTime`).
4. Books `...T11:00:00+02:00` in `TRUE_UTC`: stored `09:00Z`, response `localTime 11:00`, the slot disappears from the slots list. A legacy `...T11:30:00.000Z` booking still books the 11:30 Kigali slot (the digits are the slot), so installed betas keep working.
5. Rollback: script with `--direction to-wall-as-utc --apply`, mode unset: stored values are back to the original values (the new booking is 11:00Z) and the observations equal those of step 3.

Result: passed. Not rehearsed: a real shared database, Render, the real clients.

### Owner runbook (maintenance window) - superseded by docs/TIMEZONE-SWITCH.md (marker table, guard, time-mode check)

Do this when web #281 and mobile beta.8 (or newer) are what people use. Run the commands in your own shell; export the variables there, never paste them in chat or files.

1. Announce a short window (5-10 min). Back up first: create a Neon branch (backup) of the production branch.
2. In Render, set `APPOINTMENT_TIME_MODE=TRUE_UTC` but do not deploy yet (or deploy right after step 4, see below).
3. In your shell export `DATABASE_URL` and `DIRECT_URL` (the primary branch, not the backup), then dry run:
   `npx ts-node scripts/redate-appointments.ts`
   Check the host, the count and the earliest/latest date it prints.
4. Apply ONCE: `npx ts-node scripts/redate-appointments.ts --apply --confirm-host=<the host printed above>`. It prints `ok: N appointments moved -2 h`. Never run it twice in the same direction.
5. Deploy (or restart) the back-end with `APPOINTMENT_TIME_MODE=TRUE_UTC` immediately. The data and the mode must change together (a few minutes in between show times 2 h off).
6. Check: `GET /doctors/:id/slots` and the web receptionist list show the same clock times as before; a new booking from web and mobile appears at the chosen time; a reminder (`POST /system-admin/jobs/appointment-reminders/run`) is sent for an appointment 1 h away.
7. Rollback if anything is wrong: unset `APPOINTMENT_TIME_MODE` (or set `WALL_AS_UTC`) and run `npx ts-node scripts/redate-appointments.ts --direction to-wall-as-utc --apply --confirm-host=<host>` once, then redeploy. If a Neon backup branch exists and many bookings were made in between, prefer the script (it keeps them).

Staging/demo data is "Kigali wall clock labelled Z", so nothing needs re-dating while the mode stays `WALL_AS_UTC`.

## Known remaining items

- Other modules that format dates with the server's locale (invoices, leave notices, analytics day buckets) are unchanged; the server runs in UTC, so their day boundaries are UTC days.
- Receptionist "today" list and queue, dashboards, slots, booking and reminders use the Kigali day. The doctor list filters `from`/`to` still use the date as sent.
