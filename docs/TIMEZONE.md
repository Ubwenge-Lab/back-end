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
- `2026-05-20T09:00:00.000Z` = legacy form used by the current web and mobile clients (they send the slot digits with `Z`). It still books the 09:00 slot while `APPOINTMENT_TIME_MODE` is `WALL_AS_UTC` (default). `+00:00` counts as `Z`.
- Any other offset is converted to the real instant, then to the slot.

## Storage modes (`APPOINTMENT_TIME_MODE`)

Existing data and the current clients use **`WALL_AS_UTC`** (default): the column holds the Kigali wall clock written as if it were UTC (09:00 Kigali is stored `09:00Z`, the real instant is `07:00Z`). That is why clients that print the UTC digits show the right clock time. It is also why server features that need the real instant (reminders, join window) were 2 hours off before this change; they now convert with `appointmentInstant()`.

**`TRUE_UTC`**: the column holds the real instant (09:00 Kigali = `07:00Z`), `date` in responses is a true ISO instant and any client can format it for Kigali.

Nothing changes for clients until the owner flips the mode. Migration plan (owner decides, nothing was run against a shared database):

1. Web and mobile switch to the new fields: send `date` with `+02:00`, read `localDate`/`localTime` (or `startsAt` with a Kigali formatter) instead of printing the UTC digits of `date`.
2. Maintenance window: deploy with `APPOINTMENT_TIME_MODE=TRUE_UTC` and run `scripts/redate-appointments.ts` (dry run by default; `--apply --confirm-host=<db host>`; subtracts 2 h from every `appointments.date`, once). Rollback is the same script with `--direction to-wall-as-utc` and the mode unset.
3. After that, clients may send/read true instants and the legacy `Z` form means a real instant.

Staging/demo data is "Kigali wall clock labelled Z", so nothing needs re-dating while the mode stays `WALL_AS_UTC`.

## Known remaining items

- Other modules that format dates with the server's locale (invoices, leave notices, analytics day buckets) are unchanged; the server runs in UTC, so their day boundaries are UTC days.
- Receptionist "today" list, slots, booking and reminders use the Kigali day. The doctor list filters `from`/`to` still use the date as sent.
