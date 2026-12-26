# Game day: practise finding what went wrong

A game day is a fire drill for the API. You break staging on purpose, in small safe ways, and
practise finding the cause with the tools you will use in a real incident: Sentry, Grafana
(Loki logs, Tempo traces, metrics), the request id, the audit log and the Platform health page.
It also proves your alerts work before you need them.

Staging only. Nothing here touches patient data, and the routes cannot be switched on in production.
Background: [OBSERVABILITY.md](./OBSERVABILITY.md) (alert rules, runbook). Where to find the Grafana, Sentry and heartbeat values in the web pages: [beginner steps](./OBSERVABILITY.md#finding-the-values-in-the-web-pages-beginner-steps).

## What the kit is

| Part | What it does |
| --- | --- |
| Test routes `/api/system-admin/game-day/*` | Off by default. System admin only, audited (`GAMEDAY_TEST`), rate limited. Every reply carries the `correlationId` (the request id). Every message starts with `GAMEDAY`. |
| `scripts/game-day.mjs` | A menu that calls the routes for you, then prints the request id and where to look next. |
| This worksheet | What to do, what you should see, how to find the cause, what a fix looks like. |

Routes behind the script (you can also call them from `/api/docs`): `error-500`, `slow?ms=`, `burst-5xx?count=`,
`log-line`, `job-failure`, `job-recover`, `whoami-trace`, and `handled-500` (a helper the burst uses).
There is no route for failed sign-ins: scenario 4 uses the normal login with made-up e-mail addresses,
so no real account can be touched or locked.

## 1. Turn it on (and off again)

1. In Render open the **staging** service, then Environment. Check `APP_ENV=staging` is there.
2. Add `GAME_DAY_ENABLED` = `true`. Save. Render redeploys (a free service can take a few minutes).
3. Check: `GET /api/system-admin/setup-check` (open `/api/docs`, Authorize, Try it out) shows `flags.gameDayEnabled: true`.
4. When you finish: set `GAME_DAY_ENABLED` to `false` or delete it. Redeploy. Check the flag is false again.

If `GAME_DAY_ENABLED=true` is ever set on production the API refuses to start, by design.

## 2. Run the script

You need Node 18 or newer (`node --version`) and the repository on your computer.

```
export API_URL=https://<your-staging-service>.onrender.com
node scripts/game-day.mjs
```

On Windows PowerShell use `$env:API_URL="https://..."` and `node scripts/game-day.mjs`.

- **Token.** The script asks for a system-admin access token; what you type is hidden and it is never printed or saved.
  Easiest: run with `--login` and give the system admin e-mail and password (hidden). Or set `GAME_DAY_TOKEN`, or log in
  through `/api/docs` (Authorize) and paste the access token. Access tokens last about 15 minutes; if you see "the token was refused", get a new one.
- **Address safety.** The script refuses any address that does not look like staging (it wants words like `staging`, `dev` or `test`, or `localhost`).
  Add `--i-know` only if you are sure.
- **Free hosting.** A sleeping Render service takes up to a minute to wake. If the first call fails, open `<API_URL>/api/health/live` in a browser, wait, retry.
- Run one scenario directly: `node scripts/game-day.mjs --scenario 1`. Help: `--help`.

Each scenario prints what it did, the **request id**, and **WHERE TO LOOK NEXT**.

## 3. The question card

After every exercise, write down the answers before looking at the fix. This is the habit that matters.

| Question | Where the answer is |
| --- | --- |
| Which request? | the request id (`x-request-id`, `correlationId`) |
| Which route? | Sentry issue, the log line, the Tempo span (`http.route`) |
| Which release? | Sentry event > Release (the Render commit) |
| How many users? | Sentry issue "users" count; the audit log actors; for a burst, one admin = 1 |
| Did it spread? | Grafana 5xx ratio per route; Sentry issue count over time; other routes affected? |
| Is it still happening? | latest event time in Sentry; the 5xx panel now; `/api/health/live` |
| What changed just before? | Render deploys list; Environment changes; Platform health "last job runs" |

## 4. Exercises

The standard find-the-cause path, once you have a request id:

1. **Sentry**: Issues, search `requestId:<id>`. Read the stack trace (the top frames in your own code), the tags (route, release, role).
2. **Loki**: Grafana, Explore, data source Loki: `{service_name="evuze-api"} |= "<id>"`. Click a line; fields `correlationId` and `traceId` appear.
3. **Tempo**: Explore, Tempo, TraceQL: `{ span.app.request_id = "<id>" }`, or click `traceId` in the log line. See which step was slow or failed.
4. **Audit log**: `GET /api/system-admin/audit-logs?action=GAMEDAY_TEST` (a 500 also leaves an `HTTP_500` row with the same id).
5. **Platform health page**: database, migrations, last job runs.
6. Or all at once: `GET /api/system-admin/errors/lookup?requestId=<id>` (script scenario 7 does this).

### Exercise 1: one server error (script scenario 1)

- **Do:** run scenario 1.
- **You should see:** HTTP 500 with a `correlationId`. In Sentry a new issue "GAMEDAY test error" within about a minute. A Loki error line. A Tempo trace with an error. An `HTTP_500` audit row. A 5xx Discord summary (route only, no details). If e-mail alerts are configured, one e-mail to the admin.
- **How to find the cause:** start from the request id: Sentry stack trace points at `GameDayService.boom`. Read the message: it says it is a training error.
- **The real-life fix:** read the top frame of the stack, reproduce, fix the code, deploy, then mark the Sentry issue resolved in the release so a regression reopens it.
- **Should NOT happen:** a page. One 500 is far below the fast-burn alert.

### Exercise 2: slow requests (scenario 2)

- **Do:** scenario 2, 3500 ms, 8 requests.
- **See:** HTTP 200 but slow. In Grafana the latency histogram `http_server_request_duration_seconds_bucket` moves to the right; Tempo shows one long span for `POST /system-admin/game-day/slow`.
- **Find the cause:** in Tempo look at where the time sits: one long span with nothing under it means waiting inside the code (here: a deliberate sleep). A long `prisma:engine:db_query` means a slow query or a sleeping Neon.
- **Fix in real life:** missing index, N+1 queries, an external service without a timeout. Free Neon waking up looks the same: the first request after idle is slow.
- **Alert:** the latency rule is a ticket (morning) alert and needs more than 10% of requests over 800 ms for 15 minutes and 1 hour, so a handful of slow calls will not fire it. That is correct.

### Exercise 3: 5xx burst (scenario 3)

- **Do:** scenario 3 with 30 per round. For a quick look use 1 minute. To test the alert use 8 minutes.
- **See:** the 5xx panel on the overview dashboard jumps; the alert goes Pending, then Firing (see the checklist below). Handled 500 answers do not create Sentry issues on purpose, so you see this in metrics, not in Sentry.
- **Find the cause:** Grafana, Explore, Prometheus: `sum by (http_route) (rate(http_server_request_duration_seconds_count{service_name="evuze-api",http_response_status_code=~"5.."}[5m]))` shows which route. Then Loki/Tempo for one example.
- **Fix in real life:** if a deploy just happened, roll back on Render first, investigate afterwards.

### Exercise 4: fake failed sign-ins (scenario 4)

- **Do:** scenario 4 with 12 attempts (the script waits a minute between batches of 4, to stay under the rate limit).
- **See:** `evuze_login_failures_total{outcome="invalid_credentials"}` rises; warning lines for 401s; after 10 or more within 15 minutes one count-only Discord summary. No Sentry issue (401 is expected).
- **Find the cause:** the metric tells you how many; the logs tell you the route; the audit log shows `LOGIN_FAILURE` only for real accounts (these made-up addresses have none).
- **Real life:** many failures for one e-mail means someone is guessing a password; many from one address means the rate limit is working. Check the throttler and consider blocking at the edge.
- **Alert:** the login-attack rule needs more than 50 in 10 minutes. The rate limit stops one address reaching that, so this cannot fire from here.

### Exercise 5: log lines (scenario 5)

- **Do:** scenario 5.
- **See:** in Loki `{service_name="evuze-api"} |= "GAMEDAY"` shows an error and a warning line, each with `correlationId` and, when tracing is on, `traceId`. The error line may become a small Sentry issue (message only, at most 3 per 10 minutes).
- **Find the cause:** click the line, copy the `correlationId`, search it in Loki to see everything that request logged; click `traceId` to jump to Tempo.
- **Real life:** logs say what happened inside a request; traces say where the time went; Sentry says which code line.

### Exercise 6: a job fails (scenario 9, then 10; also try 8)

- **Do:** scenario 9 (records a failed run of a harmless job named `gameday-test-job`). Open the Platform health page. Then run scenario 8 (the real reminder job: staging only) and compare.
- **See:** the job list shows `gameday-test-job` failed with the error text, and `appointment-reminders` with its last run and result.
- **Find the cause:** read the error text, then find the matching request in the audit log (`JOB_RUN_TRIGGERED` for the manual run) or Loki.
- **Fix in real life:** a job that has not run, or failed, shows here first: check the last run time against the schedule (hourly by default).
- **Cleanup:** scenario 10 records a good run so the page turns green. The test job rows also expire by themselves after 30 days.

### Exercise 7: is it alive? (scenario 6)

- **Do:** scenario 6; answer "n" first, then "y" to also check the database.
- **See:** `/live` answers instantly and never touches the database. `/ready` checks the database: a slow answer means Neon was asleep.
- **Find the cause:** `/live` fails: the service is down or asleep (Render). `/live` fine but `/ready` fails: the database (Neon, quota or sleeping).
- **Careful:** never point a pinger at `/ready` more than every 15 to 30 minutes: it keeps free Neon awake and burns the monthly budget.

### Exercise 8: look up a request id (scenario 7)

- **Do:** scenario 7. Copy the request id. Pretend a user sent it to you.
- **See:** the lookup shows the audit rows and links to Sentry, Loki and Tempo when `SENTRY_ORG_SLUG`, `GRAFANA_URL`, `GRAFANA_LOKI_UID` and `GRAFANA_TEMPO_UID` are set; otherwise it says which setting is missing (see the [beginner steps](./OBSERVABILITY.md#finding-the-values-in-the-web-pages-beginner-steps) for where to find them).
- **Practise:** open each of the three places by hand with the id, without the links.
- **Real life:** this is step 5 of the incident runbook. A user report that includes the id turns "something broke" into one exact request.

## 5. Alert test checklist

Do this once on staging, with your phone next to you. Tick each line.

- [ ] Alerts exist in Grafana (Alerting, Alert rules): Down, Database down, Availability fast burn, Availability slow burn, Latency, Payments, Login attack.
- [ ] Contact points exist for both tiers (page: IRM mobile and Pushover; ticket: Telegram or email) and the notification policy sends `page` and `ticket` labelled alerts to the right one. Use "Test" on each contact point first.
- [ ] **Fast-burn fires.** Scenario 3, 30 per round, **8 minutes**. Expect: Pending after the ratio rises, then Firing about 5 minutes later (the rule's `for` time plus Grafana's evaluation interval). Fast burn needs a 5xx ratio above 7.2% over 5 minutes and over 1 hour, with more than 20 requests in 5 minutes. If it stays Pending, the 1 hour window is diluted by normal traffic: run another 8 minutes.
- [ ] **The page reaches the phone** with the screen locked, Do Not Disturb on, battery saver on. Acknowledge it in the IRM app.
- [ ] **It resolves** a few minutes after you stop (the 5 minute window must clear), and you get the resolved notice.
- [ ] **Ticket tier is only a morning notice.** The latency and slow-burn alerts must go to Telegram or email, never to the phone pager. Check in the notification policy that their labels do not match the page route. (Their real triggers need 30+ minutes of sustained errors or slow requests, so check the routing with the contact point test and the policy preview rather than waiting.)
- [ ] **One 500 does not page you** (scenario 1 only produces a Sentry issue and a Discord summary).
- [ ] **Discord** got one 5xx summary and no flood. Failed logins (12 or more) gave one count-only summary, no e-mail addresses.
- [ ] **Sentry** shows the issue with `requestId`, `traceId` and release tags, and no personal data.
- [ ] **Down alert** (optional): only if you are happy to stop the service on Render for 6 minutes. Otherwise skip: it needs two probe locations failing for 5 minutes.
- [ ] You can name, for each alert, which exercise would fire it, and which would not.

## 6. Cleanup

1. Set `GAME_DAY_ENABLED` to `false` (or delete it) on Render. Redeploy. Check `flags.gameDayEnabled` is false in setup-check.
2. Scenario 10 (or `POST /api/system-admin/game-day/job-recover` before turning it off) so the test job shows green.
3. Resolve or ignore the `GAMEDAY` issues in Sentry. Silence any alert still firing.
4. The audit rows (`GAMEDAY_TEST`) stay as a record; they contain no personal data beyond the admin id.
5. Close the terminal (the token was only in memory). Access tokens expire after about 15 minutes anyway.

## 7. The incident drill (the real test)

Ask the script to pick for you: `node scripts/game-day.mjs --random`.

It runs one of: single 500, slow requests, 5xx burst, failed sign-ins, log lines, failed job. It prints only the time. It does **not** tell you which one.

1. Look at the clock time it gives you (UTC and Kigali).
2. Without the script's help, use Sentry, Grafana (Loki, Tempo, metrics), the audit log (filter `GAMEDAY_TEST`) and the Platform health page to answer the question card: what failed, which route, how many, is it still happening?
3. Write your answer. Only then press Enter in the script to reveal what it was.
4. Score yourself: found the right type; found the request id; found it in under 15 minutes; knew whether to page.
5. Run it again on another day. When you can solve it three times in a row, you are ready for the real thing.

Hints if you are stuck: a Sentry issue titled GAMEDAY means a single error or a log line; no Sentry issue but a jump in the 5xx panel means a burst; a long span in Tempo means slow requests; a rise in `evuze_login_failures_total` means sign-ins; a red job on the Platform health page means a job.
