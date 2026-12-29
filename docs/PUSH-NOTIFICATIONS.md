# Push notifications and reminders

Free-tier design: Firebase Cloud Messaging (FCM, HTTP v1) for delivery, a cron job for
appointment reminders, and on-device local notifications for medication reminders. Nothing
here sends anything until the owner adds a Firebase service account; until then every push
path is a silent no-op and the in-app notification list works exactly as before.

## Architecture

```
domain event (booking, order status, prescription ready, consent request, reminder job)
   -> NotificationsService.create()          saves the in-app row, emits the socket event
        -> PushService.notifyUser()          ONE hook, fire and forget, never throws
             1. Firebase configured?          no -> stop (one debug line, ever)
             2. type in the allow-list?       no -> stop
             3. notification_prefs            pushEnabled, appointmentReminders, quiet hours (Kigali time)
             4. device_tokens (not revoked)   none -> stop
             5. localized neutral text        en / fr / rw (account language, else device language)
             6. FCM sendEachForMulticast      batches of at most 500 tokens
             7. dead tokens revoked           transient errors retried once
```

- `firebase-admin` is imported lazily, only after a valid service account is found, so a
  deployment without Firebase never loads it.
- Tokens and the service account are never logged or returned by any endpoint.
- The in-app notification is always created; push is an extra channel.

Code: `src/notifications/push.service.ts`, `push-config.ts`, `push-copy.ts`,
`device-tokens.service.ts`, `notification-prefs.service.ts`; reminders in
`src/appointments/appointment-reminders.service.ts`.

## Environment variables (Render)

| Variable | Meaning |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | The full service-account JSON as one string. |
| `FIREBASE_SERVICE_ACCOUNT_B64` | Alternative: the same JSON, base64-encoded (handy when the dashboard mangles quotes/newlines). Used only when the plain variable is empty. |
| `APPOINTMENT_REMINDER_LEADS_MIN` | Optional. Minutes before the start, comma separated, default `1440,60,10` (24 h, 1 h, 10 min). 1440 and 60 keep their `H24` / `H1` keys in `reminder_log`; any other value N is stored as `M<N>`. Values outside 2..2880 are ignored. |
| `APPOINTMENT_REMINDERS_CRON` | Optional. Cron expression for the reminder job, default `0 * * * *` (hourly). Use `*/5 * * * *` on always-on hosting for 10-minute accuracy. |
| `APPOINTMENT_REMINDER_GRACE_MIN` | Optional. How long after its boundary a lead may still be sent, default 90 (minimum 5, maximum 1440). Raise it only if you run the job less often than hourly. |
| `APPOINTMENT_REMINDERS_ENABLED` | Optional. `false` stops the job without any database access. |

`GET /api/system-admin/setup-check` reports `push: { configured: true|false }`. `true` means
the variable holds a parseable service account (project id, client email, private key). It
does not prove Firebase accepts it: see the test plan below.

## Owner setup (once)

1. Firebase console, project `e-vuze-5521a`: Project settings, Service accounts, "Generate new private key". A `.json` file downloads.
2. Open the file, copy its whole content, and paste it as the value of `FIREBASE_SERVICE_ACCOUNT_JSON` in the Render environment (staging first). If the dashboard garbles it, base64 it (`base64 -w0 file.json` on Linux) and use `FIREBASE_SERVICE_ACCOUNT_B64` instead.
3. Never paste the key into chat, an issue, a PR or the repository. Delete the downloaded file afterwards. If it ever leaks, delete the key in the Firebase console (Service accounts, Manage service account permissions, Keys) and generate a new one.
4. Redeploy, then check `setup-check` shows `push.configured: true`.
5. The Android app also needs `google-services.json` and iOS needs the APNs key uploaded in Firebase (Project settings, Cloud Messaging); those are mobile-side files and do not go in this repository.

## Mobile contract

All calls need the user's access token.

| When | Call |
| --- | --- |
| After login, and whenever the FCM token refreshes | `POST /api/notifications/devices` `{ token, platform: "android"\|"ios", appVersion?, locale? }` (rate limited; returns `{ registered: true }`; the token is never returned) |
| On logout (before the session ends) | `DELETE /api/notifications/devices/:token` (own tokens only; 404 for anything else) |
| Settings screen | `GET /api/notifications/preferences`, `PUT /api/notifications/preferences` |

- A token belongs to the last user who registered it (shared device). A user keeps at most 10 devices; the least recently seen are dropped. Tokens are removed when the account is deleted. A token FCM reports as invalid is revoked server-side and comes back by registering it again.
- Topics are not used. Do not subscribe devices to topics.
- Preferences (`PUT`, partial update): `{ pushEnabled?, appointmentReminders?, medicationReminders?, quietHours?: { start: "22:00", end: "07:00" } | null }`. Quiet hours are Kigali time (Africa/Kigali) and silence push only. `medicationReminders` is only stored: the app reads it to decide whether to schedule local medication reminders.
- Messages carry both a `notification` (title/body, shown by the OS) and `data` (all values are strings). Android uses high priority; reminders expire after 2 hours, other messages after 24 hours.

### Data keys (deep links)

| Key | When present |
| --- | --- |
| `type` | Always: a `NotificationType` such as `PRESCRIPTION_READY`, `ORDER_DELIVERED`, `APPOINTMENT_BOOKED`, `APPOINTMENT_REMINDER`, `PATIENT_CONSENT_REQUEST` |
| `notificationId` | Always: the in-app notification row (mark it read with `PUT /notifications/:id/read`) |
| `appointmentId` | Appointment booked / reminder |
| `orderId` | Order status changes |
| `prescriptionId` | Prescription ready |

### What is pushed

Allow-list: `PRESCRIPTION_READY`, `ORDER_PLACED`, `ORDER_ACCEPTED`, `ORDER_PREPARING`, `ORDER_OUT_FOR_DELIVERY`, `ORDER_READY_FOR_PICKUP`, `ORDER_DELIVERED`, `ORDER_CANCELLED`, `APPOINTMENT_BOOKED`, `APPOINTMENT_REMINDER`, `PATIENT_CONSENT_REQUEST`. Everything else (chat text, stock alerts, admin alerts) stays in the app.

Texts are short and neutral, with no medical detail, names or codes. English examples:

- "Your prescription is ready."
- "Your order is on its way."
- "Appointment tomorrow at 09:00 (Kigali time)" (24 h reminder)
- "Appointment in about 1 hour, at 09:00 (Kigali time)" (1 h reminder)
- "Your video visit starts in about 1 hour. The room opens soon." (1 h reminder, online)
- "Your appointment starts in 10 minutes, at 09:00 (Kigali time)" (10 minute reminder)
- "Your video room is open, join now." (10 minute reminder, online)
- "A hospital asked to add you as a patient. Open the app." (consent request: the code is never stored or pushed; it only arrives over the live socket and the app must fetch details after opening)

All times are Kigali time (owner decision, see `docs/TIMEZONE.md`); the text says so explicitly ("Kigali time" / "heure de Kigali" / "isaha ya Kigali").

## Appointment reminders

Job `appointment-reminders` (visible in `GET /system-admin/health`, recorded in `job_runs`) runs **hourly by default** (`APPOINTMENT_REMINDERS_CRON`, see below). SCHEDULED appointments get a reminder about 24 h, about 1 h and about 10 minutes before they start (configurable with `APPOINTMENT_REMINDER_LEADS_MIN`), for both the patient and the doctor.

The due rule does not depend on how often the job runs. On every run, for each SCHEDULED appointment that has not started, a lead is eligible when (1) its boundary has been crossed (time to start is at most the lead), (2) it was crossed at most the grace period ago (`APPOINTMENT_REMINDER_GRACE_MIN`, default 90 minutes, so a 24 h reminder is not sent 6 hours before the start after an outage), and (3) the lead was not already past when the appointment was booked (`createdAt` at or before start minus lead). Of the eligible leads only the most imminent one is sent, so a late run never stacks "tomorrow" and "in 1 hour". Examples: with an hourly tick an appointment 30 minutes away gets the 1 h reminder (worded "starts in 30 minutes", not "in about 1 hour"); an appointment booked 20 minutes ahead gets only the 10 minute reminder; nothing is ever sent once the start time has passed. The 10 minute reminder says "Your appointment starts in N minutes, at 09:00 (Kigali time)" with the real number of minutes left; for ONLINE appointments, once the video room is open (`TELEMEDICINE_OPEN_BEFORE_MIN`, default 15), "Your video room is open, join now." Each (appointment, user, kind) is claimed once in `reminder_log` (unique key), so repeated runs and two API instances cannot duplicate it; if creating the notification fails the claim is released and the next run retries. `appointmentReminders=false` silences the reminder completely; `pushEnabled=false` or quiet hours (Kigali time) still leave the in-app notification.

Times in the texts are Kigali time (see `docs/TIMEZONE.md`). The Kinyarwanda wording of the new texts is best effort and needs a native review.

### Where the job can run (free plans)

**Trade-off (honest version).** The default is an hourly tick (`0 * * * *`) because the free Render web service sleeps (its in-process cron does not run while asleep) and a 5-minute tick keeps the free Neon database awake all day, burning compute hours. With an hourly tick the 24 h and 1 h reminders go out within about an hour of their boundary (the 1 h reminder may arrive 0 to 60 minutes before the start), and the 10 minute reminder only goes out when a tick happens to land in the last 10 minutes before the start, so it is mostly replaced by the 1 h one. For 10-minute accuracy set `APPOINTMENT_REMINDERS_CRON=*/5 * * * *` on always-on hosting (a paid instance); the same code then sends each reminder within 5 minutes of its boundary. Other options: `APPOINTMENT_REMINDERS_ENABLED=false`, or an external scheduler calling the endpoint below.

- **Neon free plan:** a 5-minute job wakes the (auto-suspending) database every 5 minutes, so it effectively never sleeps (compute hours); an hourly job wakes it once an hour.
- **Render free plan:** the web service sleeps after about 15 minutes without traffic, and the in-process cron does **not** run while it sleeps. Reminders then go out late (next time something wakes the service) or, for the 10 minute one, not at all. Options, none of which needs a paid service:
  1. Later: an always-on paid instance (the in-process cron then just works).
  2. A free external pinger (for example UptimeRobot or cron-job.org) calling `GET /api/health/live` every 10 minutes keeps the service awake at the cost of using the free instance hours (about 730 h/month, a bit under a Render free workspace's 750 h).
  3. A free external scheduler calling the protected endpoint below every 5 minutes; this also wakes the service for the call (cold start about 60 s), so it combines well with option 2 or runs the job even when the in-process cron is disabled.

`POST /system-admin/jobs/appointment-reminders/run` (SYSTEM_ADMIN only; SUPER_ADMIN gets 403) runs one job tick now and returns `{ job, considered, sent }` (counts only, `Cache-Control: no-store`, throttled to 12/min). It is idempotent (the `reminder_log` claims mean extra calls send nothing new), recorded in `job_runs`, and writes an audit row `JOB_RUN_TRIGGERED` (ids and counts only). It runs even when `APPOINTMENT_REMINDERS_ENABLED=false`. Caveat: an external scheduler needs a SYSTEM_ADMIN access token, which expires, so the scheduler must log in first (two calls); keep those credentials in the scheduler's secret store, never in the repo. If this is too fiddly, prefer option 2.

## Medication reminders (on the device)

The server schedules nothing. `GET /api/prescription-requests` and `/:id` return each item with `dosage`, `frequency`, `duration`, `instructions` and an optional `schedule: { timesPerDay, days }`. The hint is parsed conservatively from the free text (for example "3 times daily" and "7 days" give `{ timesPerDay: 3, days: 7 }`) and is `null` when the text is unclear, ranged or as-needed; `days` can be `null` while `timesPerDay` is set. The app should only offer automatic reminders when `schedule` is present, let the user edit the times, and honour `medicationReminders`. These are reminders of what the doctor wrote, not medical advice.

## Test plan after the owner configures Firebase

1. `GET /system-admin/setup-check` shows `push.configured: true`.
2. On a real device: log in, grant notification permission, check `POST /notifications/devices` succeeded (200).
3. Trigger an in-app event for that user (for example place an order with the demo flow, or book an appointment) and confirm the push arrives with the localized text and that tapping it opens the right screen using `type` and the id keys.
4. Set the account language to `fr` and `rw` and repeat: text follows the language.
5. `PUT /notifications/preferences { pushEnabled: false }`, trigger again: in-app row only, no push. Restore. Try quiet hours covering the current Kigali time.
6. Book an ONLINE appointment about 1 h ahead (or wait for the window) and confirm one reminder only, with the "room opens soon" text; check `reminder_log` has one row per recipient and the next job runs add nothing.
7. Log out (`DELETE /notifications/devices/:token`) and confirm no push arrives afterwards. Uninstall the app, trigger an event, and confirm the token ends up revoked.
8. Watch the Render logs: no tokens, no key material, no repeated warnings.

## Troubleshooting: Push is not arriving

Run `POST /system-admin/push/test` (SYSTEM_ADMIN only, 5 per minute, audited as `PUSH_TEST`, `Cache-Control: no-store`):

```json
{ "email": "owner@example.com", "send": false }
```

`send` defaults to `false` (diagnosis only, nothing is sent). With `"send": true` it sends **one** generic, localised test push ("E-Vuze test notification") to the account's active devices. The response never contains a token or a credential:

```json
{
  "configured": true, "misconfigured": false,
  "firebaseInit": "ok", "firebaseProjectId": "e-vuze-5521a",
  "devices": { "active": 1, "revoked": 0, "platforms": ["android"], "lastRegisteredAt": "...", "lastSeen": "..." },
  "prefs": { "pushEnabled": true, "appointmentReminders": true, "medicationReminders": true, "quietHoursActiveNow": false },
  "send": { "attempted": true, "sent": 0, "failed": 1, "errorCodes": ["messaging/mismatched-credential"] },
  "hint": "The service account on the server belongs to a different Firebase project than the app's google-services.json. Expected project e-vuze-5521a (staging): ..."
}
```

How to read it:

| Where it stops | What it means | Fix |
| --- | --- | --- |
| `configured: false`, `misconfigured: false` | No service-account variable on the server | Set `FIREBASE_SERVICE_ACCOUNT_JSON` or `_B64` and redeploy |
| `misconfigured: true` | Variable set but not a valid key | Re-paste the whole JSON |
| `firebaseInit: "failed"` | The SDK rejected the key (see `app/...` code in the hint) | New key for project `e-vuze-5521a` |
| `devices.active: 0` | The app never registered a token (or FCM revoked it) | On the phone: sign in, allow notifications, check Profile > push setup in the app |
| `send.skippedBecause: "prefs"` / `"quiet-hours"` | Account has push off, or quiet hours (Kigali time) are active now | Change the preference |
| `errorCodes` contains `messaging/registration-token-not-registered` | Stale token (reinstall, data cleared) | Open the app while signed in to register a new token |
| `messaging/mismatched-credential` or `messaging/sender-id-mismatch` | The server's service account and the app's `google-services.json` are from different Firebase projects (expected `e-vuze-5521a` on staging) | Use one project for both |
| `messaging/third-party-auth-error` | Platform auth problem (APNs key on iOS; FCM API disabled on Android) | Fix in the Firebase console |
| `messaging/internal-error`, `server-unavailable` | Temporary FCM failure | Retry later |

Notes:

- The test does **not** revoke dead tokens (a diagnosis has no side effects); the normal send path still revokes tokens that FCM reports as not registered or invalid.
- `GET /system-admin/setup-check` shows `push: { configured, misconfigured, firebaseInit, projectId? }`. `firebaseInit` is cached state: `not-initialised-yet` until the first push or test, because reading the check never initialises Firebase. Only `project_id` (not secret) is shown.
- The server logs one warning per process per reason (not configured, push off, quiet hours, no device, each FCM error code, Firebase init failure), so the Render log shows why push is silent without a line per message.
- If the test is accepted by FCM but nothing shows on the phone, the cause is on the device (notification channel disabled, battery optimisation, Do Not Disturb, or an app build for another Firebase project).

## What is not covered

Real FCM delivery cannot be proven without the key; the code paths are covered by tests with `firebase-admin` mocked. iOS also needs the APNs key in Firebase. Topics, web push and server-side medication scheduling are intentionally not built.
