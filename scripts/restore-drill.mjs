#!/usr/bin/env node
/**
 * Backup and restore drill. Plain Node, no dependencies.
 *
 *   node scripts/restore-drill.mjs <mode> [--report] [--i-know] [--keep]
 *
 * Modes
 *   backup    pg_dump (custom format) of DRILL_SOURCE_URL into ./drill-output/. Read-only on the source.
 *   restore   restore the newest dump into a NEW database "restore_drill_<timestamp>" on DRILL_TARGET_URL
 *             (default: the local docker container evuze-pg).
 *   verify    compare the restored database with what the source looked like at backup time
 *             (and with the live source when DRILL_SOURCE_URL is set); run `prisma migrate status`.
 *   smoke     boot this repo's API against the restored database and check /api/health/ready and one demo login.
 *   cleanup   list, then drop, ONLY the scratch databases this drill created.
 *   all       backup, restore, verify, smoke; then a timing report (RTO estimate, RPO note).
 *
 * Environment (values are never printed)
 *   DRILL_SOURCE_URL       postgres URL of the database to back up (read-only use).
 *   DRILL_TARGET_URL       postgres URL of a server that may receive a scratch database (default: local evuze-pg).
 *   DRILL_PG_DOCKER_IMAGE  e.g. postgres:17, to run pg_dump/pg_restore/psql from an image when the local client is older than the server.
 *   DRILL_CHECKSUM_TABLES  comma list of tables to checksum (default: medication_registry,hospital_drug_stock).
 *   DRILL_DEMO_EMAIL       account used by `smoke` (default: owner@medplus.com, a seed user).
 *
 * Safety: connection details are passed to the PostgreSQL tools through PG* environment variables,
 * never on a command line, and are never printed. The drill only ever drops databases it recorded
 * in drill-output/state.json. Dumps contain real data: ./drill-output is gitignored, mode 700/600.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(REPO, 'drill-output');
const STATE = path.join(OUT, 'state.json');
const LOCAL_CONTAINER = 'evuze-pg';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal']);
const SHARED_HOST_HINTS = ['neon.tech', 'render.com', 'amazonaws.com', 'supabase', 'azure', 'googleusercontent', 'cloud'];
const DEFAULT_CHECKSUM_TABLES = ['medication_registry', 'hospital_drug_stock'];
const TS_COLUMNS = ['created_at', 'updated_at', 'createdAt', 'updatedAt'];

const args = process.argv.slice(2);
const MODE = args.find((a) => !a.startsWith('--'));
const FLAG = (f) => args.includes(f);
const IMAGE = (process.env.DRILL_PG_DOCKER_IMAGE || '').trim();

const log = (m = '') => process.stdout.write(`${m}\n`);
const die = (m, code = 1) => { process.stderr.write(`drill: ${m}\n`); process.exit(code); };
const nowStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const secs = (ms) => (ms / 1000).toFixed(1);

// ---------- connection handling (never printed) ----------
function parseUrl(raw, what) {
  let u;
  try { u = new URL(raw); } catch { die(`${what} is not a valid postgres URL (value not shown)`); }
  if (!/^postgres(ql)?:$/.test(u.protocol)) die(`${what} must start with postgresql://`);
  return u;
}
function pgEnv(u, dbName) {
  const e = {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: dbName ?? decodeURIComponent(u.pathname.replace(/^\//, '') || 'postgres'),
    PGCONNECT_TIMEOUT: '20',
  };
  const ssl = u.searchParams.get('sslmode');
  if (ssl) e.PGSSLMODE = ssl;
  return e;
}
function urlWithDb(u, dbName) {
  const c = new URL(u.toString());
  c.pathname = `/${dbName}`;
  c.search = c.searchParams.get('sslmode') ? `?sslmode=${c.searchParams.get('sslmode')}` : '';
  return c.toString();
}
const isLocalHost = (h) => LOCAL_HOSTS.has(h.toLowerCase());

function sanitise(text, secretsEnv) {
  let t = String(text || '');
  for (const v of Object.values(secretsEnv || {})) if (v && v.length > 3) t = t.split(v).join('***');
  return t;
}

// ---------- running PostgreSQL client tools ----------
function haveLocal(tool) { return spawnSync(tool, ['--version'], { stdio: 'ignore' }).status === 0; }
/** Build [cmd, args] for a client tool, passing PG* by name only when going through docker. */
function toolCommand(tool, toolArgs, env, mounts = []) {
  if (IMAGE) {
    const a = ['run', '--rm', '-i', '--network', 'host'];
    for (const k of Object.keys(env)) a.push('-e', k);
    for (const m of mounts) a.push('-v', m);
    a.push(IMAGE, tool, ...toolArgs);
    return ['docker', a];
  }
  if (!haveLocal(tool)) die(`${tool} not found. Install the PostgreSQL client tools, or set DRILL_PG_DOCKER_IMAGE=postgres:17 (needs Docker).`);
  return [tool, toolArgs];
}
function runTool(tool, toolArgs, env, opts = {}) {
  const [cmd, a] = toolCommand(tool, toolArgs, env, opts.mounts);
  const r = spawnSync(cmd, a, {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: opts.stdoutFd !== undefined ? ['ignore', opts.stdoutFd, 'pipe'] : ['ignore', 'pipe', 'pipe'],
  });
  return { status: r.status, stdout: r.stdout || '', stderr: sanitise(r.stderr, env) };
}
function sql(env, query) {
  const r = runTool('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-c', query], env);
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr.trim().split('\n').slice(0, 2).join(' | ')}`);
  return r.stdout.trim();
}
const qi = (n) => `"${String(n).replace(/"/g, '""')}"`;

// ---------- state ----------
function loadState() { try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return { scratch: [], timings: {} }; } }
function saveState(s) {
  ensureOut();
  writeFileSync(STATE, JSON.stringify(s, null, 2), { mode: 0o600 });
}
function ensureOut() {
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true, mode: 0o700 });
  try { chmodSync(OUT, 0o700); } catch { /* best effort on drives without chmod */ }
  const ig = spawnSync('git', ['check-ignore', '-q', 'drill-output/x'], { cwd: REPO });
  if (ig.status === 1) die('drill-output/ is not gitignored in this checkout; refusing to write dumps (they contain real data).');
}

// ---------- fingerprint of a database (names and counts only) ----------
function checksumTables() {
  return (process.env.DRILL_CHECKSUM_TABLES || DEFAULT_CHECKSUM_TABLES.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
}
function fingerprint(env) {
  // One query for all tables (counts and newest timestamps), so a slow network is paid once, not per table.
  const cols = TS_COLUMNS.map((c) => `'${c}'`).join(',');
  const out = sql(env, `with t as (select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'),
c as (select table_name, string_agg(format('max(%I)', column_name), ',') m from information_schema.columns where table_schema='public' and column_name in (${cols}) group by 1)
select t.table_name || '|' ||
 coalesce((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', t.table_name), false, true, '')))[1]::text, '0') || '|' ||
 coalesce(case when c.m is not null then (xpath('/row/c/text()', query_to_xml(format('select greatest(%s)::text as c from public.%I', c.m, t.table_name), false, true, '')))[1]::text end, '')
from t left join c using (table_name) order by t.table_name`);
  const tables = [];
  const fp = { tables: {}, migrations: null, lastMigration: null, checksums: {} };
  for (const line of out.split('\n').filter(Boolean)) {
    const [name, rows, ts] = line.split('|');
    tables.push(name);
    fp.tables[name] = { rows: Number(rows), maxTs: ts || null };
  }
  if (tables.includes('_prisma_migrations')) {
    fp.migrations = Number(sql(env, 'select count(*) from _prisma_migrations where finished_at is not null'));
    fp.lastMigration = sql(env, 'select migration_name from _prisma_migrations where finished_at is not null order by finished_at desc, migration_name desc limit 1') || null;
  }
  for (const t of checksumTables()) {
    if (!tables.includes(t)) continue;
    fp.checksums[t] = sql(env, `select coalesce(md5(string_agg(r, '|' order by r)),'empty') from (select x::text r from ${qi(t)} x order by 1 limit 2000) s`);
  }
  return fp;
}

// ---------- default target: local docker evuze-pg ----------
function defaultTargetUrl() {
  const r = spawnSync('docker', ['inspect', LOCAL_CONTAINER, '--format', '{{range .Config.Env}}{{println .}}{{end}}|{{range $p,$b := .NetworkSettings.Ports}}{{range $b}}{{.HostPort}}{{end}}{{end}}'], { encoding: 'utf8' });
  if (r.status !== 0) die(`no DRILL_TARGET_URL given and docker container ${LOCAL_CONTAINER} is not available. Start it (docker start ${LOCAL_CONTAINER}) or set DRILL_TARGET_URL.`);
  const [envPart, port] = r.stdout.split('|');
  const get = (k) => (envPart.split('\n').find((l) => l.startsWith(`${k}=`)) || '').slice(k.length + 1);
  const user = get('POSTGRES_USER') || 'postgres';
  const pw = get('POSTGRES_PASSWORD');
  if (!pw || !port.trim()) die(`could not read the ${LOCAL_CONTAINER} settings with docker inspect (is the port published?)`);
  const u = new URL('postgresql://localhost');
  u.username = user; u.password = pw; u.port = port.trim().slice(0, 5); u.pathname = '/postgres';
  return u.toString();
}
function targetUrlRaw() { return (process.env.DRILL_TARGET_URL || '').trim() || defaultTargetUrl(); }

// ---------- helpers for dumps ----------
function newestDump() {
  if (!existsSync(OUT)) return null;
  const f = readdirSync(OUT).filter((n) => /^evuze-.*\.dump$/.test(n)).sort();
  return f.length ? path.join(OUT, f[f.length - 1]) : null;
}
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// ---------- modes ----------
async function backup() {
  const raw = (process.env.DRILL_SOURCE_URL || '').trim();
  if (!raw) die('set DRILL_SOURCE_URL in your shell (not on the command line) to the database you want to back up.');
  const u = parseUrl(raw, 'DRILL_SOURCE_URL');
  const env = pgEnv(u);
  ensureOut();
  const file = path.join(OUT, `evuze-${nowStamp()}.dump`);
  log('backup: reading the source (read-only) ...');

  const t0 = Date.now();
  const fp = fingerprint(env);
  const countsMs = Date.now() - t0;
  const t1 = Date.now();
  const fd = openSync(file, 'w', 0o600);
  let r;
  try {
    r = runTool('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--lock-wait-timeout=30000'], env, { stdoutFd: fd, mounts: [] });
  } finally { closeSync(fd); }
  if (r.status !== 0) {
    rmSync(file, { force: true });
    const hint = /server version mismatch|aborting because of server version/i.test(r.stderr)
      ? '\nhint: your pg_dump is older than the server. Re-run with DRILL_PG_DOCKER_IMAGE=postgres:17 (or the server\'s major version).' : '';
    die(`pg_dump failed:\n${r.stderr.trim().split('\n').slice(0, 6).join('\n')}${hint}`);
  }
  const ms = Date.now() - t0;
  const dumpMs = Date.now() - t1;
  const size = statSync(file).size;
  const sha = await sha256File(file);
  const st = loadState();
  st.backup = {
    file: path.basename(file), bytes: size, sha256: sha, finishedAt: new Date().toISOString(),
    durationMs: ms, sourceHost: u.hostname.toLowerCase(), sourcePort: u.port || '5432',
    sourceDb: decodeURIComponent(u.pathname.replace(/^\//, '')), fingerprint: fp,
  };
  st.timings = { ...(st.timings || {}), backupMs: ms, dumpMs };
  saveState(st);
  log(`backup: ok`);
  log(`  file      ${path.relative(REPO, file)}`);
  log(`  size      ${(size / 1024).toFixed(0)} KB`);
  log(`  duration  ${secs(dumpMs)} s for the dump itself (${secs(countsMs)} s more to record table counts)`);
  log(`  sha256    ${sha}`);
  log(`  tables    ${Object.keys(fp.tables).length}, migrations applied: ${fp.migrations ?? 'n/a'}`);
}

function refuseUnsafeTarget(targetUrl, st) {
  const th = targetUrl.hostname.toLowerCase();
  const tp = targetUrl.port || '5432';
  const sh = (st.backup?.sourceHost || '').toLowerCase();
  const sp = st.backup?.sourcePort || '';
  const srcEnv = (process.env.DRILL_SOURCE_URL || '').trim();
  const srcHost = sh || (srcEnv ? parseUrl(srcEnv, 'DRILL_SOURCE_URL').hostname.toLowerCase() : '');
  if (!isLocalHost(th)) {
    if (srcHost && th === srcHost && !FLAG('--i-know')) die('refusing: the target host is the same as the source host. Restoring next to the source can hide a real loss. Use a different machine, or pass --i-know if you are sure.');
    if (!FLAG('--i-know')) die(`refusing: the target host does not look local (${th}). The drill restores into a scratch database only on your own machine. Pass --i-know to override.`);
  } else if (SHARED_HOST_HINTS.some((h) => th.includes(h)) && !FLAG('--i-know')) {
    die('refusing: the target looks like a shared host. Pass --i-know to override.');
  }
  if (isLocalHost(th) && sh && isLocalHost(sh) && tp === sp) {
    log('note: source and target are the same local server; the restore goes into a brand new database and never touches the source database.');
  }
}

function restore() {
  const st = loadState();
  const dump = newestDump();
  if (!dump) die('no dump found in drill-output/. Run the backup mode first.');
  const target = parseUrl(targetUrlRaw(), 'DRILL_TARGET_URL');
  refuseUnsafeTarget(target, st);

  const name = `restore_drill_${nowStamp().toLowerCase()}`;
  const adminEnv = pgEnv(target);
  log(`restore: creating scratch database ${name} ...`);
  sql(adminEnv, `create database ${qi(name)}`);
  st.scratch = [...(st.scratch || []), { name, host: target.hostname.toLowerCase(), port: target.port || '5432', createdAt: new Date().toISOString(), targetIsDefault: !(process.env.DRILL_TARGET_URL || '').trim() }];
  st.restored = { name, host: target.hostname.toLowerCase(), port: target.port || '5432', dump: path.basename(dump), targetIsDefault: !(process.env.DRILL_TARGET_URL || '').trim() };
  saveState(st);

  const env = pgEnv(target, name);
  const t0 = Date.now();
  const mounts = IMAGE ? [`${OUT}:/dump:ro`] : [];
  const dumpArg = IMAGE ? `/dump/${path.basename(dump)}` : dump;
  const r = runTool('pg_restore', ['--no-owner', '--no-privileges', '--dbname', name, dumpArg], env, { mounts });
  const ms = Date.now() - t0;
  // A dump from a newer server emits "SET transaction_timeout", which an older server rejects. Harmless; anything else is a failure.
  const errs = r.stderr.split('\n').filter((l) => /error:/i.test(l) && !/transaction_timeout/.test(l));
  st.timings = { ...(st.timings || {}), restoreMs: ms };
  st.restored.restoreErrors = errs.length;
  saveState(st);
  if (errs.length || (r.status !== 0 && r.status !== 1)) {
    errs.slice(0, 8).forEach((l) => log(`  ${l.slice(0, 200)}`));
    die(`restore finished with ${errs.length} unexpected error(s) (see above). The scratch database ${name} is kept for inspection; remove it with the cleanup mode.`);
  }
  log(`restore: ok in ${secs(ms)} s into ${name} on ${target.hostname}:${target.port || '5432'}`);
}

function restoredEnv(st) {
  if (!st.restored) die('nothing restored yet. Run the restore mode first.');
  const rawTarget = st.restored.targetIsDefault ? defaultTargetUrl() : (process.env.DRILL_TARGET_URL || '').trim();
  if (!rawTarget) die('set DRILL_TARGET_URL again (the same server used for the restore).');
  const t = parseUrl(rawTarget, 'DRILL_TARGET_URL');
  return { env: pgEnv(t, st.restored.name), url: urlWithDb(t, st.restored.name), target: t };
}

function runMigrateStatus(url) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url, DIRECT_URL: url, CI: '1' };
  const r = spawnSync('npx', ['prisma', 'migrate', 'status', '--schema', 'src/prisma/schema.prisma'], { cwd: REPO, env, encoding: 'utf8', timeout: 180000 });
  const out = `${r.stdout}${r.stderr}`;
  const upToDate = r.status === 0 && /Database schema is up to date/i.test(out);
  const m = out.match(/(\d+) migrations? found/i);
  return { ok: upToDate, found: m ? m[1] : null };
}

function verify() {
  const st = loadState();
  const b = st.backup;
  if (!b?.fingerprint) die('no backup fingerprint found. Run the backup mode first.');
  const { env, url } = restoredEnv(st);
  const rows = [];
  const add = (check, ok, detail) => rows.push({ check, ok, detail });

  const t0 = Date.now();
  const got = fingerprint(env);
  const want = b.fingerprint;

  const missing = Object.keys(want.tables).filter((t) => !(t in got.tables));
  const extra = Object.keys(got.tables).filter((t) => !(t in want.tables));
  add('Same list of tables', !missing.length && !extra.length,
    missing.length || extra.length
      ? `missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}`
      : `${Object.keys(want.tables).length} tables`);

  const badRows = Object.keys(want.tables).filter((t) => got.tables[t] && got.tables[t].rows !== want.tables[t].rows);
  add('Same number of rows in every table', badRows.length === 0 && !missing.length,
    badRows.length ? badRows.map((t) => `${t}: backup had ${want.tables[t].rows}, restored has ${got.tables[t].rows}`).join('; ')
      : `${Object.values(got.tables).reduce((a, x) => a + x.rows, 0)} rows in total`);

  const tsTables = Object.keys(want.tables).filter((t) => want.tables[t].maxTs !== null);
  const badTs = tsTables.filter((t) => got.tables[t]?.maxTs !== want.tables[t].maxTs);
  add('Newest created/updated time matches', badTs.length === 0 && !missing.length,
    badTs.length ? `differs in: ${badTs.join(', ')}` : missing.length ? 'incomplete: some tables are missing' : `${tsTables.length} tables with timestamps checked`);

  const csTables = Object.keys(want.checksums);
  const badCs = csTables.filter((t) => got.checksums[t] !== want.checksums[t]);
  add('Content checksum of reference tables', csTables.length > 0 && badCs.length === 0,
    csTables.length === 0 ? 'no reference table found to checksum' : badCs.length ? `content differs in: ${badCs.join(', ')}` : `${csTables.join(', ')} identical`);

  add('Migration history copied', got.migrations === want.migrations && got.migrations !== null,
    `${got.migrations ?? 'none'} applied (backup had ${want.migrations ?? 'none'})`);
  add('Last migration is the same', got.lastMigration === want.lastMigration && !!got.lastMigration,
    `${got.lastMigration ?? 'none'}${got.lastMigration === want.lastMigration ? '' : ` (backup had ${want.lastMigration ?? 'none'})`}`);

  const ms = runMigrateStatus(url);
  add('Prisma agrees the database matches this code (migrate status)', ms.ok, ms.ok ? 'schema is up to date' : 'prisma reports pending, failed or unknown migrations');

  // Optional: compare with the live source for information.
  const live = (process.env.DRILL_SOURCE_URL || '').trim();
  let liveNote = '';
  if (live) {
    try {
      const lf = fingerprint(pgEnv(parseUrl(live, 'DRILL_SOURCE_URL')));
      const changed = Object.keys(want.tables).filter((t) => lf.tables[t] && lf.tables[t].rows !== want.tables[t].rows);
      liveNote = changed.length
        ? `The live source has changed since the backup in ${changed.length} table(s) (${changed.slice(0, 6).join(', ')}). That is the data a restore from this backup would lose (the RPO).`
        : 'The live source has not changed since the backup (same row counts).';
    } catch (e) { liveNote = `Could not read the live source for comparison: ${String(e.message).slice(0, 120)}`; }
  }

  st.timings = { ...(st.timings || {}), verifyMs: Date.now() - t0 };
  const pass = rows.every((r) => r.ok);
  st.verify = { pass, rows, liveNote, at: new Date().toISOString() };
  saveState(st);

  log('');
  log(`VERIFY: ${pass ? 'PASS' : 'FAIL'}`);
  const w = Math.max(...rows.map((r) => r.check.length));
  for (const r of rows) log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(w)}  ${r.detail}`);
  if (liveNote) log(`\n  note: ${liveNote}`);
  log(pass
    ? '\nIn plain English: the restored copy has the same tables, the same number of rows, the same newest records and the same migration history as the source had when it was backed up.'
    : '\nIn plain English: the restored copy does NOT match the backup source. Do not rely on this backup until the FAIL lines above are explained.');
  return pass;
}

async function waitFor(fn, ms, step = 500) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}
function freePort() {
  return new Promise((resolve, reject) => {
    import('node:net').then(({ createServer }) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
      s.on('error', reject);
    });
  });
}
function demoPassword() {
  // The demo password is the public one in the seed file; read it from there so this script holds no password literal.
  try {
    const m = readFileSync(path.join(REPO, 'src/prisma/seed.ts'), 'utf8').match(/DEFAULT_PASSWORD\s*=\s*'([^']+)'/);
    return m ? m[1] : null;
  } catch { return null; }
}

async function smoke() {
  const st = loadState();
  const restoredInfo = restoredEnv(st);
  // Boot the API on a throwaway COPY (template) of the restored database: a login writes audit/session rows,
  // and the restored copy must stay exactly as restored so that `verify` can be re-run any time.
  const copyName = `${st.restored.name}_smoke`;
  const adminEnv = pgEnv(restoredInfo.target, 'postgres');
  sql(adminEnv, `drop database if exists ${qi(copyName)} with (force)`);
  sql(adminEnv, `create database ${qi(copyName)} template ${qi(st.restored.name)}`);
  st.scratch = [...(st.scratch || []), { name: copyName, host: st.restored.host, port: st.restored.port, createdAt: new Date().toISOString(), targetIsDefault: st.restored.targetIsDefault }];
  saveState(st);
  const env = pgEnv(restoredInfo.target, copyName);
  const url = urlWithDb(restoredInfo.target, copyName);
  const rows = [];
  const add = (check, ok, detail) => rows.push({ check, ok, detail });
  const entry = path.join(REPO, 'dist', 'main.js');
  if (!existsSync(entry)) {
    log('smoke: building the API (npx nest build) ...');
    const b = spawnSync('npx', ['nest', 'build'], { cwd: REPO, encoding: 'utf8' });
    if (b.status !== 0 || !existsSync(entry)) die('could not build the API; run `npm ci && npx nest build` first.');
  }
  const port = await freePort();
  const jwt = () => randomBytes(32).toString('hex');
  // Minimal environment on purpose: no inherited cloud credentials, no Redis, no email/SMS/storage keys.
  const childEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    NODE_ENV: 'development', APP_ENV: 'development', PORT: String(port),
    DATABASE_URL: url, DIRECT_URL: url,
    JWT_SECRET: jwt(), JWT_REFRESH_SECRET: jwt(), JWT_EXPIRATION: '15m', JWT_REFRESH_EXPIRATION: '7d',
  };
  // Run from an empty temp directory so a developer's .env file in the repo is never loaded.
  const cwd = mkdtempSync(path.join(tmpdir(), 'drill-smoke-'));
  const t0 = Date.now();
  const child = spawn(process.execPath, [entry], { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const keep = (d) => { tail = (tail + sanitise(d.toString(), childEnv)).slice(-1500); };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  let exited = false;
  child.on('exit', () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  try {
    const ready = await waitFor(async () => {
      if (exited) throw new Error('exited');
      const r = await fetch(`${base}/api/health/ready`);
      return r.status === 200 ? r : null;
    }, 90000);
    add('API starts against the restored database', !!ready, ready ? `ready after ${secs(Date.now() - t0)} s on a private port` : `did not become ready${exited ? ' (process exited)' : ''}`);
    if (!ready) log(`  last output (secrets masked):\n${tail.split('\n').slice(-8).map((l) => `    ${l.slice(0, 200)}`).join('\n')}`);
    if (ready) {
      const body = await ready.json().catch(() => ({}));
      add('/api/health/ready reports the database as up', body?.status === 'ok', `status: ${body?.status ?? 'unknown'}`);
      const email = (process.env.DRILL_DEMO_EMAIL || 'owner@medplus.com').trim();
      const has = Number(sql(env, `select count(*) from users where email='${email.replace(/'/g, "''")}'`));
      const pw = demoPassword();
      if (!has || !pw) {
        add('Demo-user login', true, 'skipped: the demo seed users are not in this database (not an error)');
      } else {
        const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
        const txt = await r.text();
        add('Demo-user login', r.status < 300 && /"accessToken"/.test(txt), `HTTP ${r.status}${/"accessToken"/.test(txt) ? ', access token issued' : ', no token'}`);
      }
    }
  } finally {
    if (!exited) {
      child.kill('SIGTERM');
      await waitFor(() => exited, 8000, 200);
      if (!exited) child.kill('SIGKILL');
    }
    rmSync(cwd, { recursive: true, force: true });
  }
  const pass = rows.every((r) => r.ok);
  st.timings = { ...(st.timings || {}), smokeMs: Date.now() - t0 };
  st.smoke = { pass, rows, at: new Date().toISOString() };
  saveState(st);
  log('');
  log(`SMOKE: ${pass ? 'PASS' : 'FAIL'}`);
  const w = Math.max(...rows.map((r) => r.check.length));
  for (const r of rows) log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.check.padEnd(w)}  ${r.detail}`);
  return pass;
}

function cleanup() {
  const st = loadState();
  const list = st.scratch || [];
  if (!list.length) { log('cleanup: no scratch databases recorded by this drill. Nothing to do.'); return true; }
  log('cleanup: scratch databases created by this drill:');
  list.forEach((s) => log(`  ${s.name}  on ${s.host}:${s.port}  (created ${s.createdAt})`));
  const keepList = [];
  for (const s of list) {
    let raw;
    try { raw = s.targetIsDefault ? defaultTargetUrl() : (process.env.DRILL_TARGET_URL || '').trim(); } catch { raw = ''; }
    if (!raw) { log(`  skip ${s.name}: set DRILL_TARGET_URL to the server that holds it`); keepList.push(s); continue; }
    const t = parseUrl(raw, 'DRILL_TARGET_URL');
    if (t.hostname.toLowerCase() !== s.host || (t.port || '5432') !== s.port) { log(`  skip ${s.name}: DRILL_TARGET_URL points at a different server`); keepList.push(s); continue; }
    if (!/^restore_drill_\d{8}t\d{6}z(_smoke)?$/.test(s.name)) { log(`  skip ${s.name}: name is not one the drill generates`); keepList.push(s); continue; }
    const adminEnv = pgEnv(t, 'postgres');
    try {
      sql(adminEnv, `drop database if exists ${qi(s.name)} with (force)`);
      const left = sql(adminEnv, `select count(*) from pg_database where datname='${s.name}'`);
      if (left !== '0') { log(`  FAILED to drop ${s.name}`); keepList.push(s); } else log(`  dropped ${s.name} (verified gone)`);
    } catch (e) { log(`  FAILED to drop ${s.name}: ${String(e.message).slice(0, 120)}`); keepList.push(s); }
  }
  st.scratch = keepList;
  if (!keepList.length) delete st.restored;
  saveState(st);
  if (FLAG('--dumps')) {
    for (const n of readdirSync(OUT)) if (/^evuze-.*\.dump$/.test(n)) { rmSync(path.join(OUT, n), { force: true }); log(`  removed dump ${n}`); }
  } else log('  (dump files are kept; add --dumps to delete them too)');
  return keepList.length === 0;
}

function writeReport() {
  const st = loadState();
  const b = st.backup; const t = st.timings || {};
  if (!b) die('nothing to report yet.');
  const rowsMd = (x) => (x?.rows || []).map((r) => `| ${r.ok ? 'PASS' : 'FAIL'} | ${r.check} | ${r.detail} |`).join('\n');
  const total = (t.backupMs || 0) + (t.restoreMs || 0);
  const md = `# Restore drill report

- Date (UTC): ${new Date().toISOString()}
- Backup file: \`${b.file}\` (${(b.bytes / 1024).toFixed(0)} KB, sha256 \`${b.sha256}\`)
- Tables: ${Object.keys(b.fingerprint.tables).length}; migrations applied at backup time: ${b.fingerprint.migrations ?? 'n/a'}
- Result: verify **${st.verify ? (st.verify.pass ? 'PASS' : 'FAIL') : 'not run'}**, smoke **${st.smoke ? (st.smoke.pass ? 'PASS' : 'FAIL') : 'not run'}**

## Timings

| Step | Seconds |
|---|---|
| Backup: dump only | ${t.dumpMs !== undefined ? secs(t.dumpMs) : 'n/a'} |
| Backup: dump + recording counts | ${t.backupMs !== undefined ? secs(t.backupMs) : 'n/a'} |
| Restore | ${t.restoreMs !== undefined ? secs(t.restoreMs) : 'n/a'} |
| Verify | ${t.verifyMs !== undefined ? secs(t.verifyMs) : 'n/a'} |
| Smoke (API start + checks) | ${t.smokeMs !== undefined ? secs(t.smokeMs) : 'n/a'} |

**RTO estimate (time to be back from a dump):** restore ${t.restoreMs !== undefined ? secs(t.restoreMs) : '?'} s + API start ${secs(t.smokeMs || 0)} s (verify, ${secs(t.verifyMs || 0)} s, is the proof step and can run after you are back up), plus the human steps (create the new database, change DATABASE_URL and DIRECT_URL, redeploy, run setup-check), which are usually the longer part. Dump and restore times grow with the data size and your network.

**RPO note:** a restore returns the data as it was when the dump finished (${b.finishedAt}). Everything written after that is lost unless the platform's point-in-time restore covers it.${st.verify?.liveNote ? ` ${st.verify.liveNote}` : ''}

## Verify

| Result | Check | Detail |
|---|---|---|
${rowsMd(st.verify)}

## Smoke

| Result | Check | Detail |
|---|---|---|
${rowsMd(st.smoke)}

_Backup plus restore alone: ${secs(total)} s. This report contains table counts and names only; no connection details and no personal data._
`;
  const f = path.join(OUT, `report-${nowStamp()}.md`);
  writeFileSync(f, md, { mode: 0o600 });
  log(`report written: ${path.relative(REPO, f)}`);
}

// ---------- main ----------
const MODES = ['backup', 'restore', 'verify', 'smoke', 'cleanup', 'all'];
if (!MODE || !MODES.includes(MODE)) {
  log(`usage: node scripts/restore-drill.mjs <${MODES.join('|')}> [--report] [--i-know] [--dumps]`);
  process.exit(MODE ? 2 : 0);
}
let ok = true;
if (MODE === 'backup') await backup();
else if (MODE === 'restore') restore();
else if (MODE === 'verify') ok = verify();
else if (MODE === 'smoke') ok = await smoke();
else if (MODE === 'cleanup') ok = cleanup();
else if (MODE === 'all') {
  const t0 = Date.now();
  await backup(); restore();
  const v = verify(); const s = await smoke();
  ok = v && s;
  const st = loadState();
  log(`\nTIMINGS: backup ${secs(st.timings.dumpMs)} s (dump) / ${secs(st.timings.backupMs)} s (with counts), restore ${secs(st.timings.restoreMs)} s, verify ${secs(st.timings.verifyMs)} s, smoke ${secs(st.timings.smokeMs)} s, total ${secs(Date.now() - t0)} s`);
  log(`RTO estimate from a dump: about ${secs(st.timings.restoreMs + st.timings.smokeMs)} s of machine time (restore + API start; verify is the proof step) plus the manual steps (see docs/BACKUP-AND-RESTORE.md).`);
  log(`RPO note: data written after ${st.backup.finishedAt} is not in this backup.`);
  log('Scratch database kept for inspection; run `node scripts/restore-drill.mjs cleanup` to drop it.');
}
if (FLAG('--report')) writeReport();
process.exit(ok ? 0 : 1);
