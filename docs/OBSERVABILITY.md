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
- The HTTP server duration histogram (`http.server.duration`, or `http.server.request.duration` depending on the instrumentation semantic-convention version) comes from the http instrumentation.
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

- Grafana Synthetic Monitoring (free tier): add an HTTP check to `https://<staging-host>/api/health/ready`, expected status 200, frequency 1 minute, two or more probe locations.
- Or UptimeRobot (free): HTTP(s) monitor on the same URL, 1 or 5 minute interval, alert contacts set to the on-call email or chat.

`/api/health/live` only proves the process is up; `/api/health/ready` also pings the database, so it is the one to monitor.

## Service level objectives

1. Availability. The fraction of successful readiness checks and non-5xx server responses over 30 days is at least 99.5%.
   - Definition: `1 - (sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api", http_response_status_code=~"5.."}[30d])) / sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api"}[30d])))`, and the synthetic readiness check success ratio over the same 30 days. Report the lower of the two. Budget: 0.5% of 30 days is about 3 hours 36 minutes.
2. Latency. The p95 of HTTP server duration for non-health routes is below 800 ms over 7 days.
   - Definition: `histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", http_route!~".*/health.*"}[7d]))) < 0.8`.

If the exporter in use names the histogram `http_server_duration_milliseconds`, divide thresholds accordingly (800 and 1500 ms).

## Alert rules

Create these in Grafana Alerting (or Sentry for the last one). Notify the on-call contact point.

1. High 5xx ratio. Fire when, for 10 minutes:
   `sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api"}[5m])) > 0.02`
2. High latency. Fire when, for 10 minutes:
   `histogram_quantile(0.95, sum by (le) (rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", http_route!~".*/health.*"}[5m]))) > 1.5`
3. Readiness failing. Fire when the external uptime check of `/api/health/ready` fails 3 consecutive checks (Synthetic Monitoring: `probe_success{job="evuze-ready"} == 0` for 3 evaluation intervals; UptimeRobot: alert after 3 failed checks).
4. New Sentry issue in production. **This rule does not exist yet: it is a manual setup step for the owner.** The Sentry free (Developer) plan alerts by email only (no Slack, Discord or webhook, one user), so Sentry cannot page anyone; treat it as an inbox. To create it: in Sentry, Alerts, Create Alert, Issues: when "A new issue is created" and environment equals `production`, action "Send a notification to" the owner's email. (Create a second copy for `staging` if wanted.) Also add a quota alert at 80%.

## Discord feed (low urgency only)

Discord is a summary feed, never a pager and never a log mirror. `src/notifications/discord-policy.ts` holds the rules:

- Only an allow-list of audit event types is posted: the 5xx summary (`HTTP_500`, route shape only), `ADMIN_PASSWORD_RESET` and `JOB_RUN_TRIGGERED`. Everything else (including every other `FAILURE` audit row) stays in the audit log only.
- Messages never contain emails, names, phone numbers, person ids, tokens, stacks, error text or request bodies. Route paths are reduced to a template (`/patients/:id`).
- Failed logins are never posted one by one. A count-only summary ("N failed sign-ins in about M minutes") is sent when at least 10 failures happen within 15 minutes, at most once per 15 minutes.
- Throttle: the same event key at most once per `DISCORD_DEDUPE_MINUTES` (10), at least 5 seconds between any two posts, and a hard cap of `DISCORD_MAX_PER_HOUR` (20) posts per hour. State is in memory, so it resets on restart.
- Audit rows are unchanged. A failed webhook call is logged without the URL and never affects the request.

## Logging and redaction

- The winston format redacts every logged object (message and metadata) before it is written: Authorization and cookie headers, passwords, tokens (access, refresh, reset), OTP and reset codes, secrets and API keys, card numbers and CVV, phone numbers and national ID numbers. Keys match case-insensitively and nested, with `_` and `-` ignored. Bearer tokens and JWTs in free text are also masked.
- The request logging interceptors log only method, route template, status, duration and opaque ids. Query strings are never logged.
- `OTP_DEV_LOG=true` is rejected at boot in staging and production (`src/config/env.validation.ts`).

## Local check

Run any HTTP server on port 4318 that accepts `POST /v1/traces` and `/v1/metrics`, then start the API with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` and make a request. Spans for it should arrive within a few seconds; requests to `/api/health/*` should produce none.
