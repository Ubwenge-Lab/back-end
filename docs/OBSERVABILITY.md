# Observability

What the API reports about itself, how to turn it on, and what to alert on.
Nothing in this repository contains an account, endpoint or token. The owner creates
the Grafana Cloud and Sentry accounts and pastes the values into the Render dashboard.

## What is wired

| Concern | Tool | On when | Code |
| --- | --- | --- | --- |
| Error reporting | Sentry (`@sentry/nestjs`) | `SENTRY_DSN` is set | `src/instrument.ts`, `src/observability/sentry-scrub.ts` |
| Traces and metrics | OpenTelemetry to Grafana Cloud (OTLP/HTTP) | `OTEL_EXPORTER_OTLP_ENDPOINT` is set | `src/observability/otel.ts`, `src/observability/metrics.ts` |
| Logs | winston, JSON in production, with redaction | console always; also sent to Grafana (Loki) over OTLP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set | `src/logger/logger.module.ts`, `src/observability/otel-log-transport.ts`, `src/observability/redact.ts` |
| Health | `/api/health/live`, `/api/health/ready` | always | `src/health/` |

`src/instrument.ts` is imported first in `src/main.ts`. With neither variable set it does nothing and startup is unchanged.

### Sentry behaviour

- `environment` is `APP_ENV` (staging runs `NODE_ENV=production` with `APP_ENV=staging`, so the two are distinguishable). If `APP_ENV` is unset it is derived from `NODE_ENV`.
- `release` is `SENTRY_RELEASE`, else `RENDER_GIT_COMMIT` (set by Render), else `GIT_SHA`.
- Trace sampling: `SENTRY_TRACES_SAMPLE_RATE`, default `0.1` in staging and production and `1.0` in development. Profiling is off unless `SENTRY_PROFILES_SAMPLE_RATE` is set.
- Only console `error` becomes an event (console `warn` does not). `sendDefaultPii` is false.
- Options are built by `buildSentryOptions` (`src/observability/sentry-options.ts`); with no `SENTRY_DSN` Sentry is never initialised.
- `beforeSend` drops 4xx HttpExceptions (400, 401, 403, 404, 429 and so on are expected client errors), so only 5xx and unexpected errors report. It redacts `Authorization`, cookie and `Set-Cookie` headers, removes request bodies on `/auth/*`, and redacts fields named password, token, otp, code, secret, refreshToken, accessToken (case-insensitive, nested), plus card, phone and national-ID fields. Signed storage URLs (`X-Amz-Signature`) and bearer/JWT strings are removed from messages, breadcrumbs, extras and contexts; keys such as `storageKey` and `signedUrl` are redacted. User context is reduced to a keyed hash (`h_...`, HMAC of the id; set `SENTRY_USER_HASH_KEY` to rotate); email, phone, name and IP are never sent. Transactions for `/health` are dropped and lat/lng are scrubbed from transaction URLs.
- Tags on 5xx events: `requestId` (the same value as the `x-request-id` response header and the `correlationId` in the error body, also stored on the audit row), `role`. The correlation middleware only accepts a client `x-request-id` of 8-128 characters `A-Z a-z 0-9 . _ -`, otherwise it generates a UUID.
- Noise control (`src/observability/sentry-noise.ts`): events and breadcrumbs titled `prisma:query ...`, and the optional-config chatter `GEMINI_API_KEY ...` / `RESEND_API_KEY ...`, are dropped (`ignoreErrors` plus `beforeSend`/`beforeBreadcrumb`). Identical message-only events (for example a repeating `console.error` line) are limited to 3 per 10 minutes; events that carry an exception, so real 5xx and unexpected errors, are never rate-limited. Prisma query logging is off unless `PRISMA_LOG_QUERIES=true` outside production. Missing optional keys are logged once at boot at warn level, never per request.
- Queued events are flushed (2 s) on SIGTERM/SIGINT.
- When OpenTelemetry is also enabled, Sentry is started with `skipOpenTelemetrySetup` and `tracesSampleRate=0`: Sentry reports errors only and Grafana owns traces, so only one tracer provider exists.

### OpenTelemetry behaviour

- Off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. When off, none of the SDK packages are loaded.
- Resource: `service.name=evuze-api` (override with `OTEL_SERVICE_NAME`), `deployment.environment=<APP_ENV>`, `service.version` from the commit variable if present.
- Auto instrumentation is limited to `http`, `express`, `nestjs-core`, `pg` and `@prisma/instrumentation` (no `fs`, no meta package). Requests to `/health/*` and `/api/health/*` are not traced.
- The HTTP server duration histogram is `http.server.request.duration` (seconds; Prometheus name `http_server_request_duration_seconds_*`). The old `http.server.duration` (ms) is not emitted by the installed instrumentation.
- Metric Views (`src/observability/otel-views.ts`) bound the cost: the server histogram keeps only `http.request.method`, `http.route` (the route template, never the raw path) and `http.response.status_code`; host, scheme, protocol, address, user agent and URL labels are dropped, and it is capped at 400 label sets (extra ones collapse into the SDK overflow series). Buckets are explicit: `0.1, 0.3, 0.8, 1.5, 5` seconds, so the 800 ms and 1.5 s thresholds below are exact bucket edges (`le="0.8"`, `le="1.5"`). The client histogram keeps only method, status and target host. Database client metrics (`db.client.*`) are dropped, and `@prisma/instrumentation` produces spans only (no metrics), so no SQL text or ids are exported as metric labels. Metrics never carry a user id, request id or order id (`src/observability/otel-views.spec.ts` proves it). Spans are different: they carry the raw URL path and client address, and the request id as `app.request_id`.
- Request id on traces: the correlation middleware sets span attribute `app.request_id` (no-op when OTEL is off, and `@opentelemetry/api` is only loaded when it is on). Sentry 5xx events get a `traceId` tag and every JSON log line gets a `traceId` field while a span is active (a log field, not a Loki label).
- Custom counters (labels are a closed set, never ids): `evuze_orders_created_total`, `evuze_payments_initiated_total`, `evuze_payments_settled_total{outcome=success|failed}`, `evuze_login_failures_total{outcome=invalid_credentials|inactive}`.
- Exporters are OTLP over HTTP with protobuf encoding. Prisma queries are traced by `@prisma/instrumentation` (Prisma 6, tracing is GA, no preview feature needed): each call produces `prisma:client:operation`, `prisma:client:serialize`, `prisma:engine:query` and `prisma:engine:db_query` spans. The SQL text carries `$n` placeholders, not parameter values. Verified against a local collector; the instrumentation version must stay on the same minor as `@prisma/client`. Like the rest of OpenTelemetry it is loaded only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
- Standard `OTEL_*` variables are honoured by the SDK. `OTEL_EXPORTER_OTLP_HEADERS` carries the Grafana token. It is never read, printed or logged by this code.

## Environment variables

| Variable | Required | Meaning |
| --- | --- | --- |
| `SENTRY_DSN` | no | Enables Sentry. Create a Node/NestJS project in Sentry and copy its DSN. |
| `SENTRY_TRACES_SAMPLE_RATE` | no | 0 to 1. Default 0.1 (staging/production), 1.0 (development). |
| `SENTRY_PROFILES_SAMPLE_RATE` | no | 0 to 1. Default 0 (profiling off). |
| `SENTRY_USER_HASH_KEY` | no | Key for the hashed user id tag (default is a fixed constant). |
| `SENTRY_ORG_SLUG` / `SENTRY_PROJECT_SLUG` | no | Only used to build the Sentry search link in `GET /system-admin/errors/lookup`. |
| `SENTRY_RELEASE` | no | Overrides the release. Render supplies `RENDER_GIT_COMMIT` automatically. |
| `DISCORD_WEBHOOK_URL` | no | Enables the low-urgency Discord feed (see below). A secret. |
| `DISCORD_DEDUPE_MINUTES` | no | Same event key at most once per this many minutes. Default 10. |
| `DISCORD_MAX_PER_HOUR` | no | Hard cap of Discord posts per hour. Default 20. |
| `PRISMA_LOG_QUERIES` | no | `true` logs Prisma queries outside production. Default off. |
| `APP_ENV` | yes in staging | `staging` or `production`; labels Sentry and OTel data. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | Enables OpenTelemetry, e.g. `https://otlp-gateway-<region>.grafana.net/otlp`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | with the endpoint | `Authorization=Basic <base64 of instanceId:token>` (a secret). |
| `OTEL_SERVICE_NAME` | no | Defaults to `evuze-api`. |
| `GRAFANA_URL` | no | Grafana base URL (https, no credentials; only the origin is used). With a data source uid below it adds deep links to `GET /system-admin/errors/lookup`. Links only, never secrets. |
| `GRAFANA_LOKI_UID` | no | Uid of the Loki data source: enables `grafanaLogsUrl`. |
| `GRAFANA_TEMPO_UID` | no | Uid of the Tempo data source: enables `grafanaTraceUrl`. |
| `OTEL_METRIC_EXPORT_INTERVAL` | no | Milliseconds, default 30000. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | no | Standard sampler settings, for example `parentbased_traceidratio` and `0.1` to cut volume. |
| `OTP_DEV_LOG` | never in staging or production | Writes OTP codes to logs. Boot fails if it is `true` when `APP_ENV` is staging or production. |

### Render settings for staging

```
APP_ENV=staging
SENTRY_DSN=<from Sentry project>
SENTRY_TRACES_SAMPLE_RATE=0.1
OTEL_EXPORTER_OTLP_ENDPOINT=<Grafana OTLP endpoint>
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <token>
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.25
```

Mark `SENTRY_DSN` and `OTEL_EXPORTER_OTLP_HEADERS` as secret values in Render. Production uses the same variables with `APP_ENV=production`.

## Creating the Grafana Cloud stack (owner action)

The repository cannot do this for you. A person with the company account must:

1. Sign up at grafana.com for a free Grafana Cloud stack. Pick the region closest to the Render region.
2. Open the stack, then Connections, then OpenTelemetry (OTLP). Copy the OTLP endpoint (looks like `https://otlp-gateway-<region>.grafana.net/otlp`) and the instance ID.
3. Generate an access token with the `metrics:write` and `traces:write` scopes (`logs:write` is required: logs are shipped over the same OTLP connection; without it the Logs tab stays empty).
4. Build the header value: base64 of `<instanceId>:<token>`, so the variable is `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic <base64>`. Grafana shows a ready-made snippet on the same page.
5. In Render, open the service, Environment, and add `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` from the steps above (plus the variables in the table). Redeploy.
6. In Grafana Explore, check the Tempo data source for service `evuze-api` and the Prometheus data source for `evuze_orders_created_total`. Note that OTLP metric names are normalised to Prometheus form, for example `http_server_duration_milliseconds_bucket` or `http_server_request_duration_seconds_bucket`; check the exact name in the metrics browser and use it in the rules below.

Paste the endpoint, instance ID and token only into Render environment variables. Never commit them to the repository, a `.env` file that is tracked, or a Postman/CI file. Rotate the token in Grafana if it is ever pasted into a ticket or chat.

## Uptime check

Use an external check so an outage of the whole service (which cannot report on itself) is noticed.

- Grafana Synthetic Monitoring (free tier): HTTP check on `https://<staging-host>/api/health/live`, expected status 200, every 1 to 5 minutes from two or more locations (one check per minute from two locations is about 86k executions a month, under the 100k free limit).
- A second check on `/api/health/ready` (it also pings the database) only every 15 to 30 minutes, to learn that the database is reachable.
- Or UptimeRobot (free): HTTP(s) monitor, 5-minute interval.

### Why Render's health check is `/live`, not `/ready`

`render.yaml` uses `healthCheckPath: /api/health/live`. `/ready` queries the database on every call, and Render calls the health check all the time while the service is awake. On the Neon free plan the database scales to zero after 5 idle minutes and the monthly compute budget is limited (100 CU-hours), so a health check that touches the database keeps Neon awake around the clock and can use the budget up in about two and a half weeks. `/live` only proves the process is up and costs no database time. Plan and instance settings are unchanged.

### Keep-alive note (free hosting, no code)

The free Render service sleeps after 15 minutes without traffic. If the owner wants it awake during working hours, call `GET /api/health/live` (and nothing else) every 10 minutes from a free scheduler such as a Cloudflare Workers cron, only inside the working window (for example 07:00 to 22:00 Kigali). Never point a keep-alive at `/api/health/ready` or any route that reads the database. Free Render gives 750 instance hours per month per workspace, which fits one always-awake service only. The repository already has `.github/workflows/keep-warm.yml`, which pings `/api/health/live` only. This is a convenience, not a promise of availability.

## Service level objectives

Histogram edges are `0.1, 0.3, 0.8, 1.5, 5` seconds, so both latency thresholds are exact.

1. Availability. The fraction of non-5xx server responses is at least 99.5% (staging target: 99% over 28 days until the service is always-on).
   - Definition: `1 - (sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api", http_response_status_code=~"5.."}[30d])) / sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api"}[30d])))`, and the synthetic `/live` probe success ratio over the same window. Report the lower of the two. Budget: 0.5% of 30 days is about 3 hours 36 minutes. Long ranges on raw histograms are slow: prefer a recording rule or the Grafana SLO app.
2. Latency. At least 95% of non-health requests complete within 800 ms over 7 days.
   - Definition: `sum(rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", le="0.8", http_route!~".*/health.*"}[7d])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[7d])) >= 0.95`

`service_name` may be exposed only through `job="evuze/evuze-api"` and `target_info` on your stack: check the metrics browser and adjust the selector.

## Alert rules

Create these in Grafana Alerting (or Sentry for the last one). Notify the on-call contact point.

1. High 5xx ratio. Fire when, for 10 minutes:
   `sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api"}[5m])) > 0.02`
2. High latency. Fire when, for 10 minutes:
   share of requests slower than 1.5 s above 5% (the same as p95 above 1.5 s, exact because 1.5 is a bucket edge):
   `1 - (sum(rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", le="1.5", http_route!~".*/health.*"}[5m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[5m]))) > 0.05`
3. Service down / database unreachable. Fire when the external check of `/api/health/live` fails 3 consecutive checks, or the (slower) `/api/health/ready` check fails twice in a row (Synthetic Monitoring: `probe_success == 0` for the check's job; UptimeRobot: alert after 3 failed checks).
4. New Sentry issue in production. **This rule does not exist yet: it is a manual setup step for the owner.** The Sentry free (Developer) plan alerts by email only (no Slack, Discord or webhook, one user), so Sentry cannot page anyone; treat it as an inbox. To create it: in Sentry, Alerts, Create Alert, Issues: when "A new issue is created" and environment equals `production`, action "Send a notification to" the owner's email. (Create a second copy for `staging` if wanted.) Also add a quota alert at 80%.

## Discord feed (low urgency only)

Discord is a summary feed, never a pager and never a log mirror. `src/notifications/discord-policy.ts` holds the rules:

- Only an allow-list of audit event types is posted: the 5xx summary (`HTTP_500`, route shape only), `ADMIN_PASSWORD_RESET` and `JOB_RUN_TRIGGERED`. Everything else (including every other `FAILURE` audit row) stays in the audit log only.
- Messages never contain emails, names, phone numbers, person ids, tokens, stacks, error text or request bodies. Route paths are reduced to a template (`/patients/:id`).
- Failed logins are never posted one by one. A count-only summary ("N failed sign-ins in about M minutes") is sent when at least 10 failures happen within 15 minutes, at most once per 15 minutes.
- Throttle: the same event key at most once per `DISCORD_DEDUPE_MINUTES` (10), at least 5 seconds between any two posts, and a hard cap of `DISCORD_MAX_PER_HOUR` (20) posts per hour. State is in memory, so it resets on restart.
- Audit rows are unchanged. A failed webhook call is logged without the URL and never affects the request.

## Search a request id (system admin)

Users see the id with an error (the `correlationId` in the body, or the `x-request-id` response header). `GET /system-admin/errors/lookup?requestId=<id>` returns the matching audit rows, a Sentry search link when `SENTRY_ORG_SLUG` is set, and, when `GRAFANA_URL` plus the data source uids are set, `grafanaLogsUrl` (Loki Explore: `{service_name="evuze-api"} | correlationId="<id>"`) and `grafanaTraceUrl` (Tempo Explore: `{ span.app.request_id = "<id>" }`). Absent variables mean the link is `null`. The links carry only the id.

## Logging and redaction

- The winston format redacts every logged object (message and metadata) before it is written: Authorization and cookie headers, passwords, tokens (access, refresh, reset), OTP and reset codes, secrets and API keys, card numbers and CVV, phone numbers and national ID numbers. Keys match case-insensitively and nested, with `_` and `-` ignored. Bearer tokens and JWTs in free text are also masked.
- The request logging interceptors log only method, route template, status, duration and opaque ids. Query strings are never logged.
- `OTP_DEV_LOG=true` is rejected at boot in staging and production (`src/config/env.validation.ts`).

## Local check

Run any HTTP server on port 4318 that accepts `POST /v1/traces` and `/v1/metrics`, then start the API with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` and make a request. Spans for it should arrive within a few seconds; requests to `/api/health/*` should produce none.
