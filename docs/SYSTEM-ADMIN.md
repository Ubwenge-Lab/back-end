# System-admin maintenance API

Read-only operational views for the `SYSTEM_ADMIN` role. `SUPER_ADMIN` is **not** included (same rule as `/system-admin/users`; only the older `/system-admin/stats` is shared with super admins). Every route sits behind `JwtAuthGuard` + `RolesGuard` (class-level `@Roles(SYSTEM_ADMIN)`), so unauthenticated calls get 401 and any other role gets 403.

All responses carry `Cache-Control: private, no-store`. No secret, credential, token, email, phone or log content is ever returned: only booleans, counts, ids and timestamps.

Existing routes are unchanged: `GET /system-admin/stats`, `GET /system-admin/users` (plus the settings routes elsewhere; audit logs are described below).

## `GET /api/system-admin/health`

```json
{
  "api": { "version": "<git commit or null>", "appEnv": "staging", "uptimeSeconds": 1234 },
  "database": { "ok": true, "latencyMs": 3.4 },
  "redis": "ok | unreachable | not configured",
  "migrations": { "applied": 17, "latest": "20261226100000_system_admin_job_runs" },
  "jobs": [
    {
      "jobName": "audit-cleanup-job",
      "lastRun": { "startedAt": "ISO", "finishedAt": "ISO | null", "ok": true, "errorMessage": null },
      "nextRunAt": "ISO | null"
    }
  ]
}
```

- `api.version`: `RENDER_GIT_COMMIT`, else `GIT_SHA`, else `null`. `appEnv` is `APP_ENV` (or derived from `NODE_ENV`).
- `database.latencyMs` is `null` when `ok` is false. `migrations` values are `null` if `_prisma_migrations` cannot be read.
- `redis` pings `REDIS_URL` with a 1.5 s connect / 1 s command budget on a short-lived connection.
- `jobs`: every named cron job (`nextRunAt` from the scheduler) merged with its latest `job_runs` row. `lastRun` is `null` if it has never run since the table was added. A row with `finishedAt: null` and `ok: null` is a run still in progress, or one cut short by a restart.
- Jobs that catch their own errors internally (verification expiry, reporting views) record `ok: true`; check their logs for per-step failures.

### Recording job runs

`@TrackJob('job-name')` (in `src/system-admin/job-run.ts`) goes directly under `@Cron` on each scheduled method. It inserts a `job_runs` row at start, updates `finishedAt`/`ok`/`errorMessage` (redacted, max 300 chars) at the end, rethrows the original error, and never lets a recording failure affect the job. Retention: rows older than 30 days are deleted after every run. Tracked jobs: `verification-expiry-job`, `platform-monthly-subscription`, `growth-table-cleanup`, `audit-cleanup-job`, `reporting-views-refresh`, `inventory-low-stock`, `inventory-expiry-check`, `inpatient-daily-ward-charges`, `appointment-reminders`.

`appointment-reminders` runs hourly by default (`APPOINTMENT_REMINDERS_CRON` overrides the schedule, e.g. `*/5 * * * *` on always-on hosting for 10-minute accuracy; the due rule is correct for any interval; `APPOINTMENT_REMINDERS_ENABLED=false` turns it off with no database access at all). It sends SCHEDULED appointments a reminder about 24 h, 1 h and 10 minutes before the start (`APPOINTMENT_REMINDER_LEADS_MIN`, default `1440,60,10`; times in Kigali time with the label "Kigali time"; the 10 minute ONLINE reminder says the video room is open). `POST /system-admin/jobs/appointment-reminders/run` (SYSTEM_ADMIN only, idempotent, audited) runs one tick now, for an external scheduler; see `docs/PUSH-NOTIFICATIONS.md` for the Neon/Render free-plan caveats. Each reminder goes out once per appointment, recipient and kind (`reminder_log` unique key, safe with two API instances). The in-app notification is always created; the push is added only when Firebase is configured and the user's preferences allow it. If the database is a serverless one that suspends when idle, a 5-minute job keeps it awake, which is why the default is hourly.

## `GET /api/system-admin/setup-check`

```json
{
  "database": true, "redis": false, "documentStorage": true, "emailProvider": true,
  "sentry": true, "otlp": false,
  "push": { "configured": false },
  "jwt": { "accessSecretOk": true, "refreshSecretOk": true, "secretsDiffer": true },
  "flags": {
    "appEnv": "staging", "enforceVerificationDocs": false,
    "aiPrescriptionReading": false, "geminiConfigured": false, "gameDayEnabled": false
  }
}
```

`jwt.*Ok` means set, at least 32 characters and not a placeholder (same rule as boot validation). Values are never read into the response. `push.configured` is true only when `FIREBASE_SERVICE_ACCOUNT_JSON` (or `_B64`) holds a parseable service account (project id, client email, private key); see `docs/PUSH-NOTIFICATIONS.md`. Without it push is a silent no-op. `flags.gameDayEnabled` is true while the training failure triggers are on (`GAME_DAY_ENABLED=true`, never in production); see `docs/GAME-DAY.md`. It should normally be false. `flags.onlinePaymentsEnabled` is false unless `ONLINE_PAYMENTS_ENABLED` is `true` or `1`; see `docs/PAYMENTS.md`.

## `GET /api/system-admin/usage`

```json
{
  "generatedAt": "ISO",
  "usersByRole": { "PATIENT": 10 },
  "pharmaciesByStatus": { "APPROVED": 2 },
  "hospitalsByStatus": { "APPROVED": 1 },
  "branchesByStatus": { "ACTIVE": 3 },
  "orders": { "last7Days": 0, "last30Days": 0 },
  "appointments": { "last7Days": 0, "last30Days": 0 },
  "verificationDocumentsPendingReview": 0
}
```

Order/appointment windows count rows by `createdAt` (new indexes `orders_createdAt_idx`, `appointments_createdAt_idx`); pending documents use the existing `(status, createdAt, id)` index. Groups with no rows are absent from the maps.

## `GET /api/system-admin/errors/lookup?requestId=<id>`

`requestId` is the value of the `x-request-id` response header / the correlation id in an error response: 8–128 characters of `A-Z a-z 0-9 . _ -`, otherwise 400.

```json
{
  "requestId": "…",
  "sentryUrl": "https://sentry.io/organizations/<org>/issues/?query=requestId%3A<id>%20project%3A<project>",
  "auditLogs": [
    { "id": "…", "createdAt": "ISO", "action": "…", "outcome": "SUCCESS", "actorRole": "…", "targetType": null, "targetId": null }
  ]
}
```

- `sentryUrl` is `null` unless `SENTRY_ORG_SLUG` is set; `SENTRY_PROJECT_SLUG` is added to the query when set. The link relies on events carrying a `requestId` tag.
- `auditLogs` are rows whose `correlationId` equals the id (newest first, max 50; index `AuditLog_correlationId_idx`). Actor email, IP, user agent and metadata are not returned. No application log text is returned.

## Database change (additive)

Migration `20261226100000_system_admin_job_runs`: new table `job_runs` plus indexes on `job_runs`, `orders(createdAt)`, `appointments(createdAt)`, `AuditLog(correlationId)`, all `IF NOT EXISTS`.

## Resetting an admin password

Use this when nobody can log in as the seeded `SUPER_ADMIN` (`admin@evuze.rw`) or `SYSTEM_ADMIN` (`sysadmin@evuze.rw`) account. There is no sign-up or e-mail reset for these roles. The tool refuses any other role.

**How these accounts are created.** `src/prisma/seed.ts` hashes `SUPER_ADMIN_PASSWORD` / `SYSTEM_ADMIN_PASSWORD` (bcrypt, cost 10) from the environment of whoever runs the seed. No hash is stored in the repo or in seed JSON, and without those variables the account is not seeded at all. Running the seed again overwrites the password of every seeded account with whatever the variables say. The seed also refuses remote (dotted) database hosts unless `ALLOW_SEED_IN_PRODUCTION=true`, and it re-sets the public demo password on every demo user, so do not use it to fix one admin; use the tool below. To give a *fresh* database its admin passwords, export `SUPER_ADMIN_PASSWORD` and `SYSTEM_ADMIN_PASSWORD` (and optionally `SUPER_ADMIN_EMAIL` / `SYSTEM_ADMIN_EMAIL`) before `npm run seed`.

**What else can block admin login.** Only `isActive = false` ("account deactivated"). There is no must-change-password flag, no lockout or failed-attempt counter on the user, and e-mail verification is not required for these two roles. (A SUPER_ADMIN whose password equals the current `SUPER_ADMIN_PASSWORD` env value is told to change it, but is not blocked. Login is rate limited per IP, which clears on its own after a minute.)

**Steps (run on your own machine; nothing secret goes into chat, files or git):**

1. In the Neon dashboard open the project, select the right branch and database, click **Connect**. Copy the **pooled** connection string; this is `DATABASE_URL`. Turn **Connection pooling** off and copy the string again; this is `DIRECT_URL`. (The same two values are also in the Render service's Environment tab.)
2. In a terminal inside the `back-end` folder, with `git pull` done and `npm ci` run:

   ```bash
   export DATABASE_URL='<pooled string>'
   export DIRECT_URL='<direct string>'
   npx ts-node scripts/reset-admin-password.ts --list
   npx ts-node scripts/reset-admin-password.ts --email admin@evuze.rw
   npx ts-node scripts/reset-admin-password.ts --email admin@evuze.rw --apply --confirm-host=<host part of DATABASE_URL>
   ```

   `--list` shows email, role, active/verified flags, token version and session count (never hashes). The second command is a dry run and writes nothing. The third asks for the new password twice (hidden, nothing is echoed); at least 12 characters, with upper case, lower case and a number or one of `@$!%*?&#`. For non-interactive use set `NEW_ADMIN_PASSWORD` instead. Repeat for `sysadmin@evuze.rw`. The tool prints only `ok` or `FAIL: <reason>` plus the email.
3. It hashes with the same algorithm and cost as change-password, raises `tokenVersion` (every old access token stops working), clears the stored refresh token and all sessions, sets `isActive = true`, and writes an `ADMIN_PASSWORD_RESET` audit row (user id and role only, never the password).
4. Afterwards: `unset DATABASE_URL DIRECT_URL`, log in with the new password, and change nothing else.

## Audit logs (SYSTEM_ADMIN only)

Audit logs belong to the SYSTEM_ADMIN. `GET /system-admin/audit-logs` is the browser; the SUPER_ADMIN gets 403 there like on the other system-admin routes.

- Newest first, plain array body. `limit` (default 100, max 200) and `cursor` (the previous response's `X-Next-Cursor`), headers `X-Total-Count` and `X-Next-Cursor`, `Cache-Control: private, no-store`.
- Filters: `action`, `actorId`, `entity` (the target type, e.g. `APPOINTMENT`), `from` and `to` (an ISO instant, or `YYYY-MM-DD` meaning the whole Kigali day). A bad date or `from` after `to` is 400.
- Row: `id, createdAt, action, outcome, actorId, actorRole, entity, targetId, correlationId, metadata`. Actor e-mail, IP address and user agent are not returned, and `metadata` goes through the shared redaction (`src/observability/redact.ts`: passwords, tokens, codes, phone and ID numbers, signed URLs and bearer/JWT strings become `[REDACTED]`).
- `GET /errors/lookup` (above) keeps returning the few audit rows of one request id.

**Old route, deprecated:** `GET /audit/logs` (offset paging, unbounded `offset`) still works for SUPER_ADMIN and SYSTEM_ADMIN for ONE release so the web can switch pages, answers with `Deprecation: true` and a `Link` to the new route, and is marked `deprecated` in OpenAPI. It will then be removed (or reduced to SYSTEM_ADMIN). Its `metadata` is now redacted too. Nothing else exposes audit rows; `GET /system-admin/stats` only shows a count.

The SUPER_ADMIN keeps the review history of a specific hospital or pharmacy inside the verification review screen (`/super-admin/verification/...`); only the global audit-log browser moved.

## Hospital staff onboarding (Hospital Admin)

- `POST /api/auth/onboard/hospital-staff` returns `{ message, userId, staffId, emailSent }` (`staffId` is the HospitalStaff id used by resend-credentials). `emailSent` is true only when the mail provider accepted the credentials email; it is false when email is not configured or sending failed (the account is still created; use resend). The temporary password is never returned or logged.
- Optional `departmentId` posts the new staff member to a department of the caller's hospital (ids from `GET /api/hospitals/{hospitalId}/departments`, rows added with `POST .../departments`). An id from another hospital is rejected with 400. Hospitals have no branch concept; the department is stored on the staff record.
- `GET /api/hospitals/{id}/staff` items also carry `userId` and `hasTempPassword` (true while the staff member has not set a permanent password, i.e. resend-credentials would not answer 409). No password or hash is returned.
- `POST /api/auth/hospital-staff/{staffId}/resend-credentials` (Hospital Admin, own hospital, 5 requests/minute) issues a new temporary password, revokes the staff member's sessions, writes an audit log entry (`HOSPITAL_STAFF_CREDENTIALS_RESENT`) and returns `{ message, emailSent }`. It answers 409 once the staff member has set a permanent password and 403 for another hospital's staff.
