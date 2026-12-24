# System-admin maintenance API

Read-only operational views for the `SYSTEM_ADMIN` role. `SUPER_ADMIN` is **not** included (same rule as `/system-admin/users`; only the older `/system-admin/stats` is shared with super admins). Every route sits behind `JwtAuthGuard` + `RolesGuard` (class-level `@Roles(SYSTEM_ADMIN)`), so unauthenticated calls get 401 and any other role gets 403.

All responses carry `Cache-Control: private, no-store`. No secret, credential, token, email, phone or log content is ever returned: only booleans, counts, ids and timestamps.

Existing routes are unchanged: `GET /system-admin/stats`, `GET /system-admin/users` (plus the audit-log and settings routes elsewhere).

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

`@TrackJob('job-name')` (in `src/system-admin/job-run.ts`) goes directly under `@Cron` on each scheduled method. It inserts a `job_runs` row at start, updates `finishedAt`/`ok`/`errorMessage` (redacted, max 300 chars) at the end, rethrows the original error, and never lets a recording failure affect the job. Retention: rows older than 30 days are deleted after every run. Tracked jobs: `verification-expiry-job`, `platform-monthly-subscription`, `growth-table-cleanup`, `audit-cleanup-job`, `reporting-views-refresh`, `inventory-low-stock`, `inventory-expiry-check`, `inpatient-daily-ward-charges`.

## `GET /api/system-admin/setup-check`

```json
{
  "database": true, "redis": false, "documentStorage": true, "emailProvider": true,
  "sentry": true, "otlp": false,
  "jwt": { "accessSecretOk": true, "refreshSecretOk": true, "secretsDiffer": true },
  "flags": {
    "appEnv": "staging", "enforceVerificationDocs": false,
    "aiPrescriptionReading": false, "geminiConfigured": false
  }
}
```

`jwt.*Ok` means set, at least 32 characters and not a placeholder (same rule as boot validation). Values are never read into the response.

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
