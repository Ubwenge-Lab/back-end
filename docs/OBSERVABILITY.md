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
| `HEARTBEAT_URL` | no | Dead-man's-switch ping URL (a secret). Pinged every 5 minutes only when the live and database checks pass. See Heartbeat. |
| `OTEL_SERVICE_NAME` | no | Defaults to `evuze-api`. |
| `GRAFANA_URL` | no | Grafana base URL (https, no credentials; only the origin is used). With a data source uid below it adds deep links to `GET /system-admin/errors/lookup`. Links only, never secrets. |
| `GRAFANA_LOKI_UID` | no | Uid of the Loki data source: enables `grafanaLogsUrl`. |
| `GRAFANA_TEMPO_UID` | no | Uid of the Tempo data source: enables `grafanaTraceUrl`. |
| `OTEL_METRIC_EXPORT_INTERVAL` | no | Milliseconds, default 30000. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | no | Standard sampler settings, for example `parentbased_traceidratio` and `0.1` to cut volume. |
| `GAME_DAY_ENABLED` | no (staging training only) | `true` registers the SYSTEM_ADMIN-only failure triggers under `/system-admin/game-day/*` (see `docs/GAME-DAY.md`). Boot fails if it is `true` in production. Turn it off after the exercise. |
| `ONLINE_PAYMENTS_ENABLED` | no (default `false`) | `true` or `1` allows starting online payments (mobile money, card). Off means cash only: online initiation answers 422 `ONLINE_PAYMENTS_DISABLED`. In production, `true` also needs the Flutterwave variables (otherwise they are optional) (names in `docs/PAYMENTS.md`). See `docs/PAYMENTS.md`. |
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

## Finding the values in the web pages (beginner steps)

The settings in the table above are just text you copy from a web page and paste into Render or Vercel. None of the values below is a password, except where marked.

### `GRAFANA_URL` (Render) and `NEXT_PUBLIC_GRAFANA_URL` (Vercel)

1. Sign in at grafana.com. Under "My Account" open your stack and click Launch.
2. Look at the address bar: it looks like `https://<your-stack>.grafana.net`. Copy only that part (no path after `.net`). That is the stack URL.
3. Use the same value for `GRAFANA_URL` in Render and `NEXT_PUBLIC_GRAFANA_URL` in Vercel. They only build links, they are not secrets.

### `GRAFANA_LOKI_UID` and `GRAFANA_TEMPO_UID`

1. In Grafana (your stack) open the menu, Connections, Data sources.
2. Click the Loki source (often named `grafanacloud-<stack>-logs`). Look at the address bar: `.../connections/datasources/edit/<uid>`. The part after `edit/` is the uid (letters, digits, dashes). Copy it into `GRAFANA_LOKI_UID`.
3. Go back, click the Tempo source (`grafanacloud-<stack>-traces`) and copy its uid into `GRAFANA_TEMPO_UID`.
4. Redeploy. Then `GET /api/system-admin/errors/lookup?requestId=<id>` returns `grafanaLogsUrl` and `grafanaTraceUrl` instead of `null`.

### `NEXT_PUBLIC_SENTRY_URL` (Vercel)

Your Sentry organisation address, for example `https://ubwenge-lab.sentry.io`. Copy it from the browser address bar when you are signed in to Sentry (only the part up to `.sentry.io`). It is a link, not a secret. In Vercel: the project, Settings, Environment Variables, add it, then redeploy: `NEXT_PUBLIC_` values are baked in when the site is built, so a change needs a new build.

### `HEARTBEAT_URL` (Render, a secret)

1. Sign up at healthchecks.io (free), create a check, set period 5 minutes and grace 10 to 15 minutes.
2. Copy its ping URL (looks like `https://hc-ping.com/<long-id>`). Paste it only into Render. Never commit or share it.
3. **Warning: the heartbeat runs a database check every 5 minutes. On the free Neon database that keeps the database awake all day and can use up the monthly budget in about two and a half weeks.** Turn it on only when the API runs on always-on hosting with a database that is meant to be awake. Leave `HEARTBEAT_URL` unset until then.

### Until then: the safe liveness signal

Use an external pinger (UptimeRobot free, Grafana Synthetic Monitoring, or a Cloudflare cron) on `https://<staging-host>/api/health/live` every 5 to 10 minutes. `/live` never touches the database. Do **not** ping `/api/health/ready` often: it queries Neon and keeps it awake; if you want a database check, once every 15 to 30 minutes at most.

### Practise

`docs/GAME-DAY.md` is a guided training kit (deliberate, safe failures on staging) for learning this workflow and testing that alerts fire.

## Service level objectives

Histogram edges are `0.1, 0.3, 0.8, 1.5, 5` seconds, so both latency thresholds are exact.

1. Availability. The fraction of non-5xx server responses is at least 99.5% (staging target: 99% over 28 days until the service is always-on).
   - Definition: `1 - (sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api", http_response_status_code=~"5.."}[30d])) / sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api"}[30d])))`, and the synthetic `/live` probe success ratio over the same window. Report the lower of the two. Budget: 0.5% of 30 days is about 3 hours 36 minutes. Long ranges on raw histograms are slow: prefer a recording rule or the Grafana SLO app.
2. Latency. At least 95% of non-health requests complete within 800 ms over 7 days.
   - Definition: `sum(rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", le="0.8", http_route!~".*/health.*"}[7d])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[7d])) >= 0.95`

3. Probe availability. The `/api/health/live` synthetic check succeeds at least 99% of the time, counted only while the service is meant to be always-on.
4. Later, business SLOs: the share of payments settled successfully, from `evuze_payments_settled_total{outcome}` against `evuze_payments_initiated_total`.

For staging use a 99% availability target over 28 days. Prefer the Grafana SLO app (it builds the SLO, dashboard and burn-rate alerts) over long `[30d]` range queries on raw histograms.

`service_name` may be exposed only through `job="evuze/evuze-api"` and `target_info` on your stack: check the metrics browser and adjust the selector.

## Paging and alert policy

Sentry is the inbox (what broke, who is hit). Grafana is the pager (how the system behaves). Discord is a feed only. Paging makes sense only once the API runs on an always-on plan: a sleeping free service cannot report on itself, and paging for it is a false alarm. On free hosting use the ticket tier (email/Telegram) and a daytime keep-alive.

### Two-tier policy

| Tier | Goes to | Examples |
| --- | --- | --- |
| Page now (phone, Do-Not-Disturb override) | Grafana IRM mobile push + Pushover emergency | outage, fast budget burn, payments broken |
| Ticket next morning | Telegram or email | slow burn, latency creep, Sentry new issue, quota near limit, missed cron job |

### Alert rules

Create these in Grafana Alerting. Metric names are exactly as exported (OTLP to Prometheus form). `service_name` and the probe `job` labels may differ on your stack: check the metrics browser first. Every rule has a `for` duration (5 to 15 minutes), uses two windows and a minimum request count, so one blip never alerts. There is no rule on a single failed probe.

1. **Down** (page): the `/api/health/live` synthetic check fails from 2 locations for 5 minutes.
   `sum(probe_success{job="evuze-live"}) == 0`, for 5m.
2. **Database down** (page): the `/api/health/ready` check (every 15 to 30 minutes) fails twice in a row.
   `sum(probe_success{job="evuze-ready"}) == 0`, for 2 x the check interval.
3. **Availability fast burn** (page; SLO 99.5%, so 14.4 x 0.005 = 7.2%): 5xx ratio above 7.2% over 5 minutes AND over 1 hour, with more than 20 requests in the window.
   `(sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*", http_response_status_code=~"5.."}[5m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[5m]))) > 0.072 and (sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*", http_response_status_code=~"5.."}[1h])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[1h]))) > 0.072 and sum(increase(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[5m])) > 20`
4. **Availability slow burn**: 5xx ratio above 3% (6 x 0.005) over 30 minutes AND 6 hours: page during the day, ticket at night.
   `(sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*", http_response_status_code=~"5.."}[30m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[30m]))) > 0.03 and (sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*", http_response_status_code=~"5.."}[6h])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[6h]))) > 0.03`
   Also a ticket when the ratio is above 0.5% over 3 days: `(sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*", http_response_status_code=~"5.."}[3d])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[3d]))) > 0.005`
5. **Latency** (ticket; page only if rule 1 or 3 is also firing): more than 10% of requests slower than 800 ms for 15 minutes AND 1 hour. 0.8 is a histogram bucket edge, so this is exact.
   `(1 - sum(rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", http_route!~".*/health.*", le="0.8"}[15m])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[15m]))) > 0.10 and (1 - sum(rate(http_server_request_duration_seconds_bucket{service_name="evuze-api", http_route!~".*/health.*", le="0.8"}[1h])) / sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api", http_route!~".*/health.*"}[1h]))) > 0.10`
6. **Payments**: page when more than 3 payments failed in 30 minutes and the failed share is above 50%:
   `sum(increase(evuze_payments_settled_total{outcome="failed"}[30m])) > 3 and sum(increase(evuze_payments_settled_total{outcome="failed"}[30m])) / sum(increase(evuze_payments_settled_total[30m])) > 0.5`
   Ticket when payments are initiated but none settle for 60 minutes in working hours:
   `sum(increase(evuze_payments_initiated_total[60m])) > 0 and sum(increase(evuze_payments_settled_total[60m])) == 0`
7. **Login attack** (ticket; also check rate limits): `sum(increase(evuze_login_failures_total[10m])) > 50`
8. **Sentry** (ticket, email): new issue in production, and quota at 80%. **These rules do not exist yet: they are a manual setup step for the owner.** The Sentry free (Developer) plan alerts by email only (no Slack, Discord or webhook, one user), so Sentry cannot page anyone. In Sentry: Alerts, Create Alert, Issues, when "A new issue is created" and environment equals `production`, send a notification to the owner's email (a second copy for `staging` if wanted). Set the quota alert under the organisation's usage settings.

### Owner setup: phone paging (needs accounts)

1. **Grafana IRM mobile app** (primary pager; the free stack includes 3 IRM users). Install the app, sign in to the stack, and in Grafana create a contact point of type IRM / Grafana OnCall for the page tier. On Android, open the app's Settings, Notifications, "This phone" and allow the "important" notification channel to override Do Not Disturb; also exempt the app from battery optimisation, auto-start restrictions and "unused app" clean-up (menu names vary by phone maker). SMS or phone calls on the free IRM plan are unconfirmed: do not rely on them.
2. **Pushover** (backup, about 5 USD once per platform, 30-day trial): create an application token, add a Pushover contact point in Grafana alerting with emergency priority (repeats until acknowledged, ignores quiet hours). Verify the priority behaviour on Pushover's API page before relying on it.
3. Ticket tier: a Telegram bot or email contact point. ntfy.sh priority 5 is a free alternative (use a long secret topic name; no SLA).
4. Test the whole chain monthly with a fake alert, on the real phone, with battery saver on. Keep every token in Grafana/Render only, never in git or chat.
5. Avoid for paging: PagerDuty (no free plan now), Opsgenie (end of sale), Discord (rate limits, muted by habit), Sentry free (email only).

### Heartbeat (dead-man's switch)

Set `HEARTBEAT_URL` to a ping URL from a service such as Healthchecks.io (free Hobbyist plan: 20 checks). The API's existing scheduler (`src/health/heartbeat.service.ts`) requests it every 5 minutes, and only when the liveness check and the database readiness check both pass. If pings stop arriving, the service or its database is unhealthy (or the process is asleep). Configure the check with a 5 minute period and 10 to 15 minutes of grace, and route its alert to the ticket tier (page tier once the API is always-on). Unset means nothing is sent and nothing touches the database. Do not enable it on a scale-to-zero free database: the readiness check queries the database every 5 minutes and would keep it awake. The URL is a secret: set it only in Render, it is never logged.

### Incident runbook (keep a copy in the vault)

1. Acknowledge the page in the IRM app.
2. Open the Grafana "evuze overview" dashboard: probe, 5xx ratio, latency, last deploy.
3. Was there a deploy? Roll back on Render.
4. Open `GET /system-admin/health`: database, migrations, last job runs.
5. Take a request id from the user or from Sentry and run the lookup below.
6. Is Neon asleep or over its quota? Is Render out of hours or restarting?
7. Write three lines in the incident note: time, cause, fix.

### Customer SLA

No customer-facing SLA until the API is on always-on paid hosting. Free Render sleeps and may restart at any time, and free Neon suspends after 5 idle minutes. Until then promise best effort only; the targets in this document are internal objectives.

## Discord feed (low urgency only)

Discord is a summary feed, never a pager and never a log mirror. `src/notifications/discord-policy.ts` holds the rules:

- Only an allow-list of audit event types is posted: the 5xx summary (`HTTP_500`, route shape only), `ADMIN_PASSWORD_RESET` and `JOB_RUN_TRIGGERED`. Everything else (including every other `FAILURE` audit row) stays in the audit log only.
- Messages never contain emails, names, phone numbers, person ids, tokens, stacks, error text or request bodies. Route paths are reduced to a template (`/patients/:id`).
- Failed logins are never posted one by one. A count-only summary ("N failed sign-ins in about M minutes") is sent when at least 10 failures happen within 15 minutes, at most once per 15 minutes.
- Throttle: the same event key at most once per `DISCORD_DEDUPE_MINUTES` (10), at least 5 seconds between any two posts, and a hard cap of `DISCORD_MAX_PER_HOUR` (20) posts per hour. State is in memory, so it resets on restart.
- Audit rows are unchanged. A failed webhook call is logged without the URL and never affects the request.

## Search a request id (system admin)

Users see the id with an error (the `correlationId` in the body, or the `x-request-id` response header). `GET /system-admin/errors/lookup?requestId=<id>` returns the matching audit rows, a Sentry search link when `SENTRY_ORG_SLUG` is set, and, when `GRAFANA_URL` plus the data source uids are set, `grafanaLogsUrl` (Loki Explore: `{service_name="evuze-api"} | correlationId="<id>"`) and `grafanaTraceUrl` (Tempo Explore: `{ span.app.request_id = "<id>" }`). Absent variables mean the link is `null`. The links carry only the id.

In Grafana directly: Loki `{service_name="evuze-api"} | correlationId="<id>"` (a log field, so structured metadata, not a label; confirm the exact field name in Explore), then follow the `traceId` field to Tempo; or TraceQL `{ span.app.request_id = "<id>" }`. In Sentry search `requestId:<id>`. The mobile app tags its Sentry events with the same `requestId`.

## Logging and redaction

- The winston format redacts every logged object (message and metadata) before it is written: Authorization and cookie headers, passwords, tokens (access, refresh, reset), OTP and reset codes, secrets and API keys, card numbers and CVV, phone numbers and national ID numbers. Keys match case-insensitively and nested, with `_` and `-` ignored. Bearer tokens and JWTs in free text are also masked.
- The request logging interceptors log only method, route template, status, duration and opaque ids. Query strings are never logged.
- `OTP_DEV_LOG=true` is rejected at boot in staging and production (`src/config/env.validation.ts`).

## Silent failures: what is reported and how to read it

Some failures are swallowed on purpose because the caller must not fail (a push, an email, a
reminder, an upload, a scheduled job). They used to leave only a log line, which Sentry never saw
(only `console.error` is captured, not the Nest logger). `reportSilentFailure(area, operation,
error, { count? })` in `src/observability/silent-failure.ts` reports them without adding noise.

What an event looks like:
- Message `Silent failure: <area>.<operation>` (fixed text, never the raw error message or stack).
- Tags `area`, `operation` (`<area>.<operation>`) and `error_code` (a short code such as an FCM or
  Prisma code, else the error class name).
- Fingerprint `[area, operation, error code]`, so one problem is one Sentry issue.
- Optional context `silent_failure`: `count` (failures in that run) and `suppressedSincePrevious`.
- Never user data, tokens, emails, phone numbers, request bodies or URLs.

Noise control: each fingerprint is reported at most once per 15 minutes per process, at most 30
events per hour per process, nothing without `SENTRY_DSN`, and it never throws. 4xx errors and
`prisma:query` stay dropped by the existing filters. Scheduled jobs report once per run (with a
failure count), never once per item.

Areas reported (build alert rules on the `operation` tag, e.g. `operation:push.*` or `area:job`):
- `push`: `init`, `unconfigured`, `misconfigured`, `send` (unexpected error), `send-rejected`
  (provider refused: auth, quota, sender; dead tokens are routine and not reported), `dispatch`.
- `notification`: `create`, `chat`, `prescription-request`, `verification-review`.
- `email`: one operation per template method (`sendVerificationEmail`, ...), `invoice-paid`,
  `error-alert`, `unconfigured` (production only).
- `reminder`: `create-failed`, `claim-not-released` (with `count`).
- `job`: the job name (any `@TrackJob` job that fails, `verification-expiry-job`,
  `growth-table-cleanup`, `dose-event-purge`, `platform-monthly-subscription`, `inpatient-daily-ward-charges`) and
  `record-run` (the `job_runs` row could not be written).
- `audit`: `write`, `cleanup`.
- `storage`: `scan-purge`, `scan-remove`, `upload-delete`, `lab-result-upload`, `signup-document`,
  `signup-document-fallback`, `verification-delete`.
- `payment`: `verify-provider`, `insurance-claim-dispatch`, `provider-*` (outage, 5xx, 401/403 only).
- `webhook`: `mtn-amount-mismatch`, `hospital-amount-mismatch`.
- `orders`: `moh-surveillance`.

Deliberately not reported: expected 4xx, dead push tokens, cache/optional-value parse fallbacks,
Discord feed errors, socket auth rejections, health probes (they already report their own state),
and `console.error` sites (already captured and rate limited by the existing console integration).
The `RESEND_API_KEY`/`GEMINI_API_KEY` messages stay filtered as before.

To add a site: call `reportSilentFailure('<area>', '<fixed operation>', error)` in the catch and keep
the swallow. Use fixed strings for area and operation, never ids or user input.

## Local check

Run any HTTP server on port 4318 that accepts `POST /v1/traces` and `/v1/metrics`, then start the API with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` and make a request. Spans for it should arrive within a few seconds; requests to `/api/health/*` should produce none.
