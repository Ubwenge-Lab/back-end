#!/usr/bin/env node
/**
 * Game day: safe, repeatable ways to make STAGING fail on purpose, so the owner can practise
 * finding the cause with Sentry, Grafana (Loki logs, Tempo traces, metrics), the request id,
 * the audit log and the Platform health page, and can check that alerts fire.
 *
 * Plain Node (18+), no dependencies. Walkthrough: docs/GAME-DAY.md.
 *
 *   node scripts/game-day.mjs                     # menu
 *   node scripts/game-day.mjs --scenario 1        # one scenario, no menu
 *   node scripts/game-day.mjs --random            # incident drill: the scenario name is hidden
 *   node scripts/game-day.mjs --help
 *
 * API_URL (or --api) is the staging API address, e.g. https://<your-service>.onrender.com
 * The token is read from GAME_DAY_TOKEN or a hidden prompt (or --login: email + hidden password).
 * The token is never printed, never written to disk and only sent to the API address you gave.
 */
import { randomBytes, randomInt } from 'node:crypto';
import readline from 'node:readline';

// ---------- small helpers ----------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d;
};
let quietTicks = false;
const tick = () => { if (!quietTicks) process.stdout.write('.'); };
const line = (s = '') => console.log(s);
const rule = () => line('-'.repeat(72));

const HELP = `Game day script (staging only).

  node scripts/game-day.mjs [--api URL] [--scenario N] [--random] [--login] [--yes]
                            [--count N] [--ms N] [--minutes N] [--i-know]

  --api URL       staging API address (or set API_URL)
  --scenario N    run one scenario (1-10) without the menu
  --random        incident drill: runs a hidden scenario; you work out what it was, then type reveal
  --login         ask for a system-admin email and a hidden password and sign in for you
  --yes           skip the "are you sure" questions (scenarios 6 ready-check and 8)
  --count/--ms/--minutes   answers for the questions of the chosen scenario
  --i-know        allow an address that does not look like staging (the API still refuses in production)

Token: set GAME_DAY_TOKEN, or you will be asked (typing is hidden). It is never printed.`;

if (flag('help') || flag('h')) {
  line(HELP);
  process.exit(0);
}

// ---------- target address safety ----------
const STAGING_HINT = /(staging|stage|stg|dev|test|qa|sandbox|preview)/i;
const PROD_HINT = /(prod|production|live)/i;

function parseTarget(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { error: 'That is not a web address. Example: https://my-staging-api.onrender.com' };
  }
  if (u.username || u.password) return { error: 'Do not put a username or password inside the address.' };
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!local && u.protocol !== 'https:') return { error: 'Use https:// (plain http is only allowed for localhost).' };
  const host = u.hostname;
  const looksProd = !local && PROD_HINT.test(host);
  const looksStaging = local || STAGING_HINT.test(host);
  return { origin: u.origin, host, local, looksProd, looksStaging };
}

const rawApi = opt('api') || process.env.API_URL || '';
if (!rawApi) {
  line('Missing API address. Set API_URL or use --api https://<your-staging-api>.');
  line('Run with --help for details.');
  process.exit(2);
}
const target = parseTarget(rawApi.trim());
if (target.error) {
  line(target.error);
  process.exit(2);
}
if (!flag('i-know') && (target.looksProd || !target.looksStaging)) {
  line(`REFUSING to run against ${target.host}: it does not look like a staging address.`);
  line('This kit is for staging only. (The API itself also refuses these routes in production.)');
  line('If you are sure this is a staging or test server, add --i-know.');
  process.exit(2);
}
if (flag('i-know') && target.looksProd) {
  line(`WARNING: ${target.host} looks like production. A production API answers 404 to these routes, but do not rely on it.`);
}
const BASE = `${target.origin}/api`;

// ---------- prompts ----------
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let muted = false;
const origWrite = rl._writeToOutput?.bind(rl);
if (origWrite) {
  rl._writeToOutput = (s) => {
    if (!muted) origWrite(s);
    else if (s.includes('\n')) origWrite('\n');
  };
}
let closed = false;
rl.on('close', () => { closed = true; });
const ask = (q, { hidden = false } = {}) =>
  new Promise((resolve) => {
    if (closed) return resolve('');
    rl.question(q, (a) => {
      muted = false;
      resolve(a.trim());
    });
    muted = hidden;
  });

// ---------- HTTP ----------
let token = '';
const newId = () => `gd-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

async function call(method, path, { body, auth = true, query } = {}) {
  const id = newId();
  const url = `${BASE}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  const headers = { 'x-request-id': id, accept: 'application/json' };
  if (auth) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(70000) });
    const ms = Date.now() - t0;
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.status, ms, json, requestId: res.headers.get('x-request-id') || json?.correlationId || id, sent: id };
  } catch (e) {
    return { status: 0, ms: Date.now() - t0, json: null, requestId: id, sent: id, networkError: e?.name || 'error' };
  }
}

function explainBad(r) {
  if (r.status === 0) {
    return `Could not reach the API (${r.networkError}). A free Render service sleeps: open ${target.origin}/api/health/live in a browser, wait up to a minute, and try again.`;
  }
  if (r.status === 401) return 'The token was refused (they last about 15 minutes). Get a fresh one, or use --login.';
  if (r.status === 403) return 'That account is not a SYSTEM_ADMIN.';
  if (r.status === 404) return 'The game-day routes are not on. In Render set GAME_DAY_ENABLED=true (staging only), redeploy, and try again.';
  if (r.status === 429) return 'Rate limit reached. Wait a minute and try again (this is the throttler doing its job).';
  return null;
}

// ---------- WHERE TO LOOK NEXT ----------
const kigali = (d = new Date()) => d.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', hour12: false });

function where({ id, sentry, extra = [], discord, alerts, wait }) {
  line();
  line('WHERE TO LOOK NEXT');
  if (id) {
    line(`  Request id : ${id}`);
    line(`  Sentry     : ${sentry ?? `Issues > search  requestId:${id}  (environment: staging)`}`);
    line(`  Loki logs  : Grafana > Explore > Loki >  {service_name="evuze-api"} |= "${id}"`);
    line(`  Tempo      : Grafana > Explore > Tempo > TraceQL >  { span.app.request_id = "${id}" }`);
  }
  for (const e of extra) line(`  ${e}`);
  line(`  Audit log  : GET /api/system-admin/audit-logs?action=GAMEDAY_TEST  (or the Audit logs page)`);
  if (discord) line(`  Discord    : ${discord}`);
  if (alerts) line(`  Alerts     : ${alerts}`);
  line(`  Wait       : ${wait ?? 'logs and Sentry in about 1 minute, metrics and traces in 1 to 3 minutes.'}`);
  line('  (Staging on a free plan may be asleep or slow; the first call can take up to a minute.)');
  rule();
}

const done = (what, r, extraFacts = []) => {
  line();
  line(`WHAT I JUST DID: ${what}`);
  if (r) line(`  Answer : HTTP ${r.status} in ${r.ms} ms`);
  line(`  Time   : ${new Date().toISOString()} (UTC) = ${kigali()} Kigali`);
  for (const f of extraFacts) line(`  ${f}`);
};

const GD = '/system-admin/game-day';

// ---------- scenarios ----------
async function gd(path, method = 'POST', opts) {
  const r = await call(method, `${GD}${path}`, opts);
  return r;
}

async function s1() {
  const r = await gd('/error-500');
  const bad = explainBad(r);
  if (bad) return line(bad);
  done('asked the API to throw ONE deliberate unexpected server error (500).', r, [
    `Body : ${JSON.stringify(trim(r.json))}`,
  ]);
  where({
    id: r.requestId,
    sentry: `Issues > a new issue "GAMEDAY test error" (search requestId:${r.requestId}); tags show requestId, traceId, release`,
    discord: 'a "5xx" summary (route shape only, no details) within a few minutes; only one per 10 minutes for the same route',
    alerts: 'ONE 500 must NOT page you. A single error is far below the fast-burn alert (needs a 7.2% error ratio and more than 20 requests). Sentry sends an email only for NEW issues in "production" if you set that rule.',
  });
  return r;
}

async function s2() {
  const ms = clamp(opt('ms') ?? (await ask('How slow, in milliseconds? (0-5000, Enter = 2000): ')), 0, 5000, 2000);
  const n = clamp(opt('count') ?? (await ask('How many slow requests? (1-10, Enter = 5): ')), 1, 10, 5);
  const ids = [];
  let last;
  for (let i = 0; i < n; i++) {
    last = await gd('/slow', 'POST', { query: { ms: String(ms) } });
    const bad = explainBad(last);
    if (bad) return line(bad);
    ids.push(last.requestId);
    tick();
  }
  line();
  done(`made ${n} requests that each wait ${ms} ms before answering.`, last, [`Request ids: ${ids.join(', ')}`]);
  where({
    id: ids[0],
    extra: [
      'Dashboard  : "evuze overview" > latency panel (share of requests under 800 ms). Metrics: http_server_request_duration_seconds_bucket',
      'Tempo      : the span for POST /system-admin/game-day/slow lasts about the delay you chose',
    ],
    alerts: 'The latency alert (ticket tier) needs more than 10% of requests over 800 ms for 15 minutes AND 1 hour. A few slow calls will NOT fire it: on a quiet staging, only sustained slow traffic would. That is expected.',
    wait: 'metrics in 1 to 3 minutes (the API exports every 30 s).',
  });
}

async function s3() {
  const count = clamp(opt('count') ?? (await ask('How many 500 answers per round? (1-30, Enter = 30): ')), 1, 30, 30);
  const minutes = clamp(opt('minutes') ?? (await ask('Keep repeating for how many minutes? (1-15, Enter = 1; use 8 to test the alert): ')), 1, 15, 1);
  const end = Date.now() + minutes * 60000;
  let round = 0;
  let firstId = '';
  let total = 0;
  let last;
  do {
    round++;
    last = await gd('/burst-5xx', 'POST', { query: { count: String(count) } });
    const bad = explainBad(last);
    if (bad) return line(bad);
    firstId ||= last.requestId;
    total += last.json?.handled500 ?? 0;
    line(`  round ${round}: ${last.json?.handled500 ?? 0} of ${count} handled 500 answers (${last.ms} ms)`);
    if (Date.now() + 45000 < end) await sleep(45000);
    else break;
  } while (Date.now() < end);
  done(`made ${total} handled 500 responses in ${round} round(s) (the API calls itself; no Sentry events are created for these on purpose).`, last);
  where({
    id: firstId,
    sentry: 'Nothing new here: these are handled 500 answers, not crashes. Use scenario 1 for a Sentry issue.',
    extra: [
      'Dashboard  : "evuze overview" > 5xx ratio panel; Explore (Prometheus): sum(rate(http_server_request_duration_seconds_count{service_name="evuze-api",http_response_status_code=~"5.."}[5m]))',
    ],
    alerts: `FAST-BURN needs the 5xx ratio above 7.2% over 5 min AND 1 hour, with more than 20 requests, for 5 minutes, so it can fire only after you keep bursting for about 6 to 8 minutes (run with ${minutes < 8 ? 'more minutes' : 'these minutes'}), plus Grafana's evaluation interval (about 1 minute). Expect it to go Pending, then Firing, and the page to reach your phone. Stop bursting and it resolves on its own after some minutes. Discord should get no per-request noise.`,
    wait: '2 to 3 minutes for the graph; 6 to 12 minutes for the alert to turn Firing.',
  });
}

async function s4() {
  const total = clamp(opt('count') ?? (await ask('How many fake failed sign-ins? (1-20, Enter = 5): ')), 1, 20, 5);
  const perBatch = 4; // the login throttle is 5 per minute per address; stay under it
  let sent = 0;
  let attempted = 0;
  let got401 = 0;
  let firstId = '';
  while (sent < total) {
    const batch = Math.min(perBatch, total - sent);
    for (let i = 0; i < batch; i++) {
      // Fake address and a fresh random password: no real account is involved or can be locked.
      const email = `gameday-${randomBytes(5).toString('hex')}@example.com`;
      const r = await call('POST', '/auth/login', { auth: false, body: { email, password: randomBytes(12).toString('base64url') } });
      firstId ||= r.requestId;
      if (r.status === 429) {
        line('Rate limit reached (this is the throttler working). Stopping early.');
        sent = total;
        break;
      }
      attempted++;
      if (r.status === 401) got401++;
      else if (r.status !== 401) {
        const bad = explainBad(r);
        if (bad) return line(bad);
      }
      sent++;
      tick();
    }
    if (sent < total) {
      process.stdout.write(' (waiting 65 s to stay under the login rate limit) ');
      await sleep(65000);
    }
  }
  line();
  done(`sent ${attempted} sign-in attempts with made-up e-mail addresses (gameday-<random>@example.com) and random passwords; ${got401} answered 401 as expected.`, null);
  where({
    id: firstId,
    sentry: 'Nothing: wrong passwords are expected 401 answers and Sentry ignores them.',
    extra: [
      'Metric     : evuze_login_failures_total{outcome="invalid_credentials"} (Grafana Explore > Prometheus)',
      'Logs       : {service_name="evuze-api"} |= "401" (warning lines with the request id)',
    ],
    discord: attempted >= 10 ? 'a count-only "N failed sign-ins in about M minutes" summary (needs 10 or more within 15 minutes; at most one per 15 minutes)' : 'nothing yet: the summary needs 10 or more within 15 minutes (run again, or choose 12)',
    alerts: 'The login-attack alert (ticket tier) needs MORE than 50 failures in 10 minutes. The rate limit makes that impossible from one address, so this exercise cannot fire it. That is a good sign, not a gap.',
  });
}

async function s5() {
  const r = await gd('/log-line');
  const bad = explainBad(r);
  if (bad) return line(bad);
  done('asked the API to write one ERROR and one WARNING log line, both starting with GAMEDAY.', r);
  where({
    id: r.requestId,
    sentry: `The error line may appear as a small "GAMEDAY test error log line" issue (message only, at most 3 per 10 minutes). The warning line does not.`,
    extra: ['Loki query : {service_name="evuze-api"} |= "GAMEDAY"   then click a line: fields correlationId and traceId; click traceId to jump to Tempo'],
  });
}

async function s6() {
  const live = await call('GET', '/health/live', { auth: false });
  line();
  line(`WHAT I JUST DID: asked "are you alive?" (GET /api/health/live). Answer: HTTP ${live.status} in ${live.ms} ms. This never touches the database.`);
  const yes = flag('yes') || /^y(es)?$/i.test(await ask('Also check the database (GET /api/health/ready)? It wakes the free Neon database. (y/N): '));
  if (yes) {
    const ready = await call('GET', '/health/ready', { auth: false });
    line(`  Ready check : HTTP ${ready.status} in ${ready.ms} ms (a slow first answer means Neon or Render was asleep).`);
  } else line('  Skipped the database check.');
  where({
    extra: [
      'Platform health page (system admin): database, migrations and last job runs',
      'Uptime probe: Grafana Synthetic Monitoring or UptimeRobot on /api/health/live (never ping /ready often)',
      'These calls are not traced and not counted in the request metrics on purpose.',
    ],
    alerts: 'Nothing should fire. The "Down" alert needs the live probe to fail from 2 locations for 5 minutes.',
  });
}

async function s7() {
  const w = await gd('/whoami-trace', 'GET');
  const bad = explainBad(w);
  if (bad) return line(bad);
  done('asked "who am I in the logs?": the API returned the request id and trace id of this very call.', w, [
    `Request id : ${w.json?.correlationId ?? w.requestId}`,
    `Trace id   : ${w.json?.traceId ?? '(none: OpenTelemetry is off or this call was not sampled)'}`,
  ]);
  const id = w.json?.correlationId ?? w.requestId;
  const l = await call('GET', '/system-admin/errors/lookup', { query: { requestId: id } });
  if (l.status === 200) {
    line('  The system-admin lookup for that id says:');
    line(`    audit rows found : ${Array.isArray(l.json?.auditLogs) ? l.json.auditLogs.length : '?'}`);
    line(`    Sentry link      : ${l.json?.sentryUrl ?? 'not configured (set SENTRY_ORG_SLUG)'}`);
    line(`    Grafana logs     : ${l.json?.grafanaLogsUrl ?? 'not configured (set GRAFANA_URL and GRAFANA_LOKI_UID)'}`);
    line(`    Grafana trace    : ${l.json?.grafanaTraceUrl ?? 'not configured (set GRAFANA_URL and GRAFANA_TEMPO_UID)'}`);
  } else {
    line(`  The lookup call answered HTTP ${l.status}. ${explainBad(l) ?? ''}`);
  }
  where({ id, extra: ['Practise: open Sentry, Loki and Tempo by hand with this id, without the links above.'] });
}

async function s8() {
  line('This runs the REAL appointment-reminder job on staging. It sends real reminders to any staging');
  line('appointments that are due (each is sent once only). Use it only on staging with test data.');
  if (!flag('yes') && !/^y(es)?$/i.test(await ask('Run it now? (y/N): '))) return line('Cancelled.');
  const r = await call('POST', '/system-admin/jobs/appointment-reminders/run');
  const bad = explainBad(r);
  if (bad) return line(bad);
  done('ran the appointment-reminder job once.', r, [`Result : ${JSON.stringify(trim(r.json))}`]);
  where({
    id: r.requestId,
    extra: ['Platform health page > job "appointment-reminders": last run time and ok/failed'],
    discord: 'a "job run triggered" note (allow-listed event JOB_RUN_TRIGGERED)',
    alerts: 'Nothing should fire. A second run sends nothing new (it is safe to repeat).',
    wait: 'the Platform health page updates at once.',
  });
}

async function s9() {
  const r = await gd('/job-failure');
  const bad = explainBad(r);
  if (bad) return line(bad);
  done('recorded ONE failed run of a harmless made-up job named "gameday-test-job".', r, [`Recorded error : ${r.json?.recordedError ?? '?'}`]);
  where({
    id: r.requestId,
    sentry: 'Nothing: the failure is recorded, not crashed.',
    extra: ['Platform health page > last job runs: "gameday-test-job" shows FAILED with the error text', 'Clean up with scenario 10 (records a good run so the page turns green again)'],
    wait: 'the Platform health page shows it immediately.',
  });
}

async function s10() {
  const r = await gd('/job-recover');
  const bad = explainBad(r);
  if (bad) return line(bad);
  done('recorded ONE successful run of "gameday-test-job" (undoes scenario 9 on the Platform health page).', r);
  where({ id: r.requestId });
}

const trim = (j) => (j && typeof j === 'object' ? Object.fromEntries(Object.entries(j).slice(0, 8)) : j);

const SCENARIOS = [
  [1, 'One server error (500)', s1],
  [2, 'Slow requests', s2],
  [3, '5xx burst (tests the 5xx alert)', s3],
  [4, 'Fake failed sign-ins (made-up e-mails only)', s4],
  [5, 'Error + warning log lines', s5],
  [6, 'Is it alive? (live check, optional database check)', s6],
  [7, 'Request-id lookup practice', s7],
  [8, 'Run the reminder job now', s8],
  [9, 'Record a failed test job', s9],
  [10, 'Record a good test job run (cleanup for 9)', s10],
];

// ---------- token ----------
async function getToken() {
  if (process.env.GAME_DAY_TOKEN?.trim()) return process.env.GAME_DAY_TOKEN.trim();
  if (flag('login')) {
    const email = await ask('System-admin e-mail: ');
    const password = await ask('Password (typing is hidden): ', { hidden: true });
    const r = await call('POST', '/auth/login', { auth: false, body: { email, password } });
    const t = r.json?.accessToken ?? r.json?.tokens?.accessToken ?? r.json?.data?.accessToken;
    if (r.status !== 200 || !t) {
      line(`Sign-in did not work (HTTP ${r.status}). Use GAME_DAY_TOKEN instead (see docs/GAME-DAY.md).`);
      process.exit(1);
    }
    return t;
  }
  return ask('Paste the staging system-admin access token (typing is hidden, it is never shown): ', { hidden: true });
}

// ---------- main ----------
async function runOne(n) {
  const sc = SCENARIOS.find(([k]) => k === n);
  if (!sc) return line('Unknown scenario.');
  rule();
  line(`Scenario ${sc[0]}: ${sc[1]}`);
  rule();
  await sc[2]();
}

async function drill() {
  const pool = [1, 2, 3, 4, 5, 9];
  const pick = pool[randomInt(pool.length)];
  const quiet = console.log;
  const buf = [];
  const preset = ['count', 'ms', 'minutes'];
  // Fixed, small settings so a drill is short; output is captured and hidden until "reveal".
  argv.push('--count', pick === 3 ? '15' : pick === 4 ? '5' : '3', '--ms', '3500', '--minutes', '1');
  void preset;
  console.log = (...a) => buf.push(a.join(' '));
  quietTicks = true;
  const started = new Date();
  try {
    await runOne(pick);
  } finally {
    console.log = quiet;
  }
  rule();
  line('INCIDENT DRILL STARTED (details hidden on purpose).');
  line(`Something went wrong on staging around ${started.toISOString()} UTC (${kigali(started)} Kigali).`);
  line('Use Sentry, Grafana (Loki, Tempo, metrics), the audit log and the Platform health page.');
  line('Answer the question card in docs/GAME-DAY.md: which failure was it, which route, how many, is it still happening?');
  rule();
  await ask('When you have an answer, press Enter to reveal... ');
  line(`The scenario was number ${pick}: ${SCENARIOS.find(([k]) => k === pick)[1]}`);
  line('Here is what the script printed at the time:');
  for (const b of buf) line(b);
}

try {
  line(`Game day against ${target.origin}  (staging training only; every call is labelled GAMEDAY and audited)`);
  token = await getToken();
  if (!token) {
    line('No token given.');
    process.exit(1);
  }
  const preset = opt('scenario');
  if (flag('random')) await drill();
  else if (preset) await runOne(Number(preset));
  else {
    for (;;) {
      line();
      for (const [n, name] of SCENARIOS) line(`  ${String(n).padStart(2)}  ${name}`);
      line('   q  Quit');
      const a = await ask('Choose: ');
      if (/^q/i.test(a)) break;
      await runOne(Number(a));
    }
  }
  line();
  line('Finished. Remember to set GAME_DAY_ENABLED back to false (or remove it) on Render when you are done.');
} finally {
  rl.close();
}
