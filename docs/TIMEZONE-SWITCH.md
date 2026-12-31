# Time-zone switch: WALL_AS_UTC to TRUE_UTC (runbook and readiness)

Plain English for the owner. Background and the full route list are in `docs/TIMEZONE.md`.

**What changes.** Today the database stores the Kigali wall clock labelled as UTC (09:00 in Kigali is stored `09:00Z`, the real moment is `07:00Z`). After the switch it stores the real moment (`07:00Z`). Kigali is UTC+2 all year, no daylight saving, so the conversion is always exactly 2 hours.

**What stays the same for people.** Every screen, reminder, e-mail and calendar entry still shows Kigali time. Nothing in this document was run against the shared (Neon) database; the owner runs the commands below.

## 1. Readiness verdict

The back-end, the web app and mobile beta.8 or newer are ready for the switch once the three pull requests listed in section 8 are deployed. Blockers that remain are all owner steps: apply one additive migration, deploy, run the re-date tool once, set one environment variable.

Every place that reads or writes an appointment time was checked under TRUE_UTC:

| Area | Result under TRUE_UTC |
|---|---|
| Booking (`POST /appointments/book`, receptionist booking and reschedule) | Correct. `+02:00` and no-offset strings are the Kigali slot. A legacy `...Z` string (installed betas) is also read as the Kigali slot digits (new in this change; `APPOINTMENT_Z_BOOKING=INSTANT` turns it into a real instant later). |
| Slot generation (`/doctors/:id/slots`) | Correct. Doctor schedules are `HH:mm` Kigali strings; the booked-slot lookup uses the stored value of the Kigali day. Tested: 08:00 shift, a 00:30 booking and a 23:30 booking next to the day boundary. |
| Reminder job (24 h, 1 h, 10 min) | Correct. Windows are computed from the real instant; tested at exact instants around Kigali midnight, the lead boundaries and the "already started" cut-off in both modes. New guard: if the mode and the recorded data state disagree the job sends nothing and reports it. |
| Push scheduling | Server push only, driven by the reminder job. The app schedules no appointment reminders locally (`kigaliLocation()` is used for dose reminders only). Nothing to change. |
| Video room window and join | Correct. `opensAt` / `closesAt` are real instants in both modes. |
| Availability, "already started", cancel rules | Correct (real instant). |
| Calendar (`.ics`) and add-to-calendar | Correct. The server `.ics` uses the real instant; the app uses `startsAt`. |
| Receptionist day list, queue, dashboards (doctor, nurse, receptionist) | Correct. They use the Kigali day window in either mode. |
| CSV exports | Correct. Three appended columns hold UTC start, Kigali date, Kigali time. The old `appointmentDate` column is the stored value, so it differs by 2 h after the switch; read the new columns. |
| Audit logs, notifications, `createdAt` columns | Real UTC instants already. Unchanged. |
| Seed data | Seeds write Kigali wall clock labelled Z (the default mode). Re-seed or run the re-date tool after the switch. |
| **Gap fixed:** walk-in check-in (`date: new Date()`) | Was the real instant even in WALL_AS_UTC (2 h off in today's mode). Now written in the current convention. |
| **Gap fixed:** doctor leave approval and "affected appointments" count | Leave dates are Kigali days labelled Z. In TRUE_UTC the 00:00-02:00 appointments of the first day would have been missed. Bounds now converted per mode. |
| **Gap fixed:** deleting a patient account cancels future appointments | Boundary was "now" against a shifted value (2 h off in today's mode). Fixed. |
| **Gap fixed:** referral PDF appointment date | Printed the server's UTC date of the stored value, wrong for 00:00-02:00 Kigali visits in TRUE_UTC. Now prints the Kigali day. |
| **Gap fixed (web):** receptionist dashboard, patient messages | Assumed the stored date is wall-clock-as-Z. Now use `startsAt` (web PR in section 8). |
| Not changed, by design | `GET /appointments?from=&to=` uses the dates exactly as the client sends them. Hospital-staff leave (not appointments) is untouched. Text of notifications that were already sent keeps the old wording. |

No other table stores an appointment instant. `reminder_log.sentAt`, `notifications.createdAt`, telemedicine session logs and invoices hold real moments or date-only values; reminders are computed from `appointments.date` on every run (nothing is pre-scheduled), so there is nothing else to move.

## 2. What each installed client does

| Client | Reads times from | Books with | After the flip |
|---|---|---|---|
| Web (current, deployed from `dev`/main) | `startsAt`, `localDate`, `localTime` | `+02:00` | Right once the web fix in section 8 is deployed. |
| Mobile beta.8 and newer (tags `v0.1.0-beta.8` ... `beta.16`) | `startsAt`, `localDate`, `localTime` | `+02:00` when the slots reply has `utcOffset` | Right. **No new mobile release needed.** |
| Mobile beta.7 and older | the UTC digits of `date` | `...:00.000Z` (slot digits) | Bookings are right (the Z compatibility rule). Displayed times are 2 h early **unless** `APPOINTMENT_LEGACY_DATE_FIELD=true` is set, which keeps serving `date` as the Kigali wall clock labelled Z while the database stores real UTC. Ask those testers to update, then remove the variable. |

Compatibility switches (both default off, both only matter in TRUE_UTC):

- `APPOINTMENT_LEGACY_DATE_FIELD=true`: `date` in responses stays the wall clock labelled Z; `startsAt` is always the real instant. Set it at the flip if any tester still has beta.7 or older. No response shape changes; the extra fields `timeZone`, `startsAt`, `localDate`, `localTime` are already sent in both modes.
- `APPOINTMENT_Z_BOOKING=INSTANT`: read a `...Z` booking string as a real instant. Leave it unset while any installed client still sends the legacy form.

## 3. The re-date tool

`scripts/redate-appointments.ts` (committed with this change; it was git-ignored before).

```
npx ts-node scripts/redate-appointments.ts                       # dry run, default
npx ts-node scripts/redate-appointments.ts --apply --confirm-host=<db host printed by the dry run>
npx ts-node scripts/redate-appointments.ts --direction to-wall-as-utc --apply --confirm-host=<host>   # rollback
```

- Dry run prints the host, the marker state, the number of appointments, earliest and latest stored dates, how many rows change UTC day, and five before/after pairs. Dates only: no ids, names or e-mails.
- **Marker.** The additive migration `20270101120000_appointment_time_state` creates the one-row table `appointment_time_state`. No row means "WALL_AS_UTC". The tool only moves data from the state it expects, so **a second apply is refused, and a rollback before an apply is refused** (the dry run says so too). After a rollback the state is back to WALL_AS_UTC and a new apply is possible.
- **Transaction.** One transaction: locks the marker row, blocks writes to `appointments` (reads and everything else continue; a booking made in those seconds waits), moves every row in one `UPDATE`, checks the row count and the sum of all instants, writes the marker and a history entry. Any failure rolls everything back. The exact shift is -2 h to TRUE_UTC and +2 h for the rollback, so a rollback also keeps appointments booked after the switch.
- Needs `DATABASE_URL` and `DIRECT_URL` exported in the shell of the person running it.

Scratch rehearsal (done 1 Jan 2027, throw-away database in the local `evuze-pg` container, dropped afterwards): dry run changes nothing; rollback before apply refused; apply with a wrong host refused; apply moved 4 of 4 rows exactly -2 h (including a 00:30 and a 01:59 row that moved to the previous UTC day); second apply refused; rollback restored the original values; second rollback refused; re-apply allowed. `src/appointments/appointment-time-flip.pg.spec.ts` repeats the whole sequence with real services (list, slots, reminders, video window, booking in both modes) and passed.

## 4. Read-only checks (SYSTEM_ADMIN login)

1. `GET /system-admin/time-mode` shows `envMode`, `dataMode`, `match`, the compatibility switches and the next three appointments as times only. After the flip: `match: true`, `envMode: TRUE_UTC`.
2. `GET /system-admin/health` is healthy and the migration list includes `20270101120000_appointment_time_state`.
3. A demo patient login: `GET /appointments` shows each upcoming visit with `localDate` / `localTime` equal to what the web shows (and `startsAt` 2 h earlier than the old stored value).
4. `GET /doctors/<demo doctor id>/slots?date=<a weekday>` still lists the doctor's usual 08:00 slots, and the slot of an existing booking is absent.
5. Web receptionist day list for a demo hospital shows the same clock times as before the switch.

## 5. Runbook, exact order

Pick a quiet hour (late evening Kigali time, no booked visit in the next hour; the whole thing takes 10-15 minutes). Tell testers in advance: "short maintenance, bookings may wait a minute, update the app to the latest beta".

1. **Before anything.** Make sure the three pull requests in section 8 are merged into the branch Render deploys and that web is deployed. Mobile: confirm which beta people use (`v0.1.0-beta.8` or newer is fine).
2. **Back up.** Create a Neon branch of the production branch (name it `pre-time-switch`).
3. **Pause reminders.** In Render set `APPOINTMENT_REMINDERS_ENABLED=false` (the in-process cron stops; if an outside scheduler calls `POST /system-admin/jobs/appointment-reminders/run`, pause that too). Redeploy. This is belt and braces: the job also refuses to send while the mode and the data disagree.
4. **Deploy the code** with the migration (`npx prisma migrate deploy` runs on deploy, or run it yourself). Check `GET /system-admin/time-mode`: `dataMode: WALL_AS_UTC`, `envMode: WALL_AS_UTC`, `match: true`.
5. **Dry run** in your own shell with `DATABASE_URL` and `DIRECT_URL` exported (production, not the backup branch):
   `npx ts-node scripts/redate-appointments.ts`
   Check the host, the count and the earliest/latest dates look right.
6. **Apply once:**
   `npx ts-node scripts/redate-appointments.ts --apply --confirm-host=<host from step 5>`
   Expect `ok: N appointments moved -2 h; data state is now TRUE_UTC`.
7. **Set the mode immediately** in Render: `APPOINTMENT_TIME_MODE=TRUE_UTC`. If any tester still has beta.7 or older, also set `APPOINTMENT_LEGACY_DATE_FIELD=true`. Deploy. Steps 6 and 7 should be minutes apart: in between, times are 2 h off.
8. **Verify** with the five checks in section 4.
9. **Resume reminders:** set `APPOINTMENT_REMINDERS_ENABLED=true` (or delete the variable), redeploy. Trigger once with `POST /system-admin/jobs/appointment-reminders/run` if you want to see it work.
10. **Watch the first real reminder.** Book a demo visit about 70 minutes ahead and confirm the "1 hour" reminder arrives, saying the same clock time as the booking screen (see section 6).

### Rollback

If anything looks wrong after step 7:

1. Render: delete `APPOINTMENT_TIME_MODE` (or set `WALL_AS_UTC`) and `APPOINTMENT_LEGACY_DATE_FIELD`. Deploy. (The reminder job pauses itself while the mode and data disagree.)
2. `npx ts-node scripts/redate-appointments.ts --direction to-wall-as-utc --apply --confirm-host=<host>` (once; a second run is refused).
3. `GET /system-admin/time-mode` shows `WALL_AS_UTC`, `match: true`. Resume reminders.
4. Only if the data itself is damaged (not expected): restore the Neon branch from step 2, then bookings made since are lost, so prefer the script.

## 6. What to verify afterwards (people-level)

- **A reminder fires at the right local minute.** Demo visit at 15:00 Kigali: the 1 hour reminder arrives between 14:00 and about 14:05 (5-minute tick; the default hourly tick can be up to an hour late and then says "in about 30 minutes", never a wrong clock time) and its text says 15:00 (Kigali time).
- **Booking shows the right hour.** Book the 09:00 slot on web and on the phone; both show 09:00; `GET /appointments` gives `startsAt` 07:00Z, `localTime` 09:00.
- **Around midnight.** A visit at 00:30 Kigali shows 00:30 on the next calendar day (stored `22:30Z` the day before). It must not appear on the previous day in any list.
- **Video visit.** The room opens 15 minutes before the Kigali start time.

## 7. Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `APPOINTMENT_TIME_MODE` | `WALL_AS_UTC` | `TRUE_UTC` after the re-date. |
| `APPOINTMENT_LEGACY_DATE_FIELD` | off | TRUE_UTC only: keep serving `date` as wall clock labelled Z (old betas). |
| `APPOINTMENT_Z_BOOKING` | legacy slot digits | `INSTANT`: read `...Z` booking strings as real instants. |
| `APPOINTMENT_TIME_GUARD` | on | `off`: let the reminder job run even if the mode and the data state disagree. |
| `APPOINTMENT_REMINDERS_ENABLED` | on | `false` pauses the in-process reminder cron. |
| `APPOINTMENT_REMINDERS_CRON`, `APPOINTMENT_REMINDER_LEADS_MIN`, `APPOINTMENT_REMINDER_GRACE_MIN`, `TELEMEDICINE_OPEN_BEFORE_MIN` | see `docs/TIMEZONE.md` / code | Unchanged by the switch. |

## 8. Pull requests

- Back-end: re-date tool and marker migration, TRUE_UTC fixes, compatibility switches, time-mode check, tests, this document.
- Web: receptionist dashboard and patient messages read `startsAt`.
- Mobile: none needed (beta.8 and newer already read `startsAt`, `localDate`, `localTime` and send `+02:00`).

## 9. Not verified

Nothing was run against Neon, Render or the real devices. Verified on a scratch Postgres (migration, tool, full rehearsal spec), by unit tests with exact instants, and by reading the web and mobile code. Not verified: real push delivery after the flip, an installed beta.7 device, the production timing of the lock in step 6.
