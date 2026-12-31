# Backups and restore drill: owner runbook

Plain English. One person, no budget: Neon (free) for the database, Cloudflare R2 for documents, Render (free) for the API. The goal is not "we have backups". The goal is **you have proved, this month, that a backup restores, and you know how long it takes and what you lose.**

Related: [BACKUPS.md](BACKUPS.md) (the older dump and drift-check scripts, still valid), [MIGRATIONS.md](MIGRATIONS.md), [LEGACY-DOCUMENTS.md](LEGACY-DOCUMENTS.md).

## 1. What is backed up, where, today

| Thing | Where it lives | What protects it | Limit on the free plan (checked against vendor docs, December 2026) |
|---|---|---|---|
| Database (users, appointments, stock, orders, audit log) | Neon Postgres | **Point-in-time restore**: roll back or branch from any moment inside the history window. **Branches** are instant copies you can keep as snapshots. | History window **6 hours**, change history capped at **1 GB per project**. **10 branches** per project, **1 manual snapshot**, no scheduled backups. 1 GB storage per project. Source: [Neon plans](https://neon.com/docs/introduction/plans). Plans change: re-check the Neon console (Settings > Storage) before relying on the number. |
| Your existing "backup" Neon branch | Same Neon project | A copy of the data as of the day you made it. It is a **snapshot of that day**, not a rolling backup, and it lives in the same project and account as production. | Counts toward the 10 branches and the storage cap. Losing the project or the account loses it too. |
| Uploaded documents (scans, lab files, ID images) | Cloudflare R2 bucket | R2 stores objects redundantly inside Cloudflare. That protects against a disk failing, **not** against someone deleting or overwriting a file. | Free tier per month: 10 GB-month storage, 1 million write-type (Class A) and 10 million read-type (Class B) operations, free egress; Standard storage only. Source: [R2 pricing](https://developers.cloudflare.com/r2/pricing/). |
| Redis (rate-limit counters, queues) | Redis | **Not a source of truth.** Losing it resets counters and drops queued jobs; nothing permanent is stored. No backup needed. | n/a |
| The API itself | Render free | **Stateless.** Code is in GitHub; settings are Render environment variables. A lost service is rebuilt from the repo plus the env vars (see section 7). | Free services sleep when idle; no data is kept on disk. |
| Secrets (database URLs, JWT secrets, ENCRYPTION_KEY, R2 keys) | Render environment (and wherever you keep a copy) | Only as good as your own copy. See section 7. | n/a |

### What is NOT backed up

- **Anything older than 6 hours that you did not dump or branch yourself.** Neon's rolling history is 6 hours. An accidental delete noticed tomorrow is gone unless you have a dump or branch from before it.
- **A copy outside Neon.** The backup branch is inside the same Neon project. If the project or account is lost, so is the branch. Only a dump on your own machine (or an encrypted copy elsewhere) survives that.
- **R2 documents against deletion or overwrite.** I could not find an object-versioning feature in Cloudflare's R2 documentation; what R2 offers is **bucket locks** (block deletes/overwrites for a period) and **lifecycle rules** (expire objects). Check the dashboard to confirm what your account has. Until you add a lock or keep your own copy, a deleted document is gone.
- **Redis contents** (by design) and **Render's disk** (there is none that matters).
- **Environment variables.** Render does not give you a backup of them. If you lose the only copy of `ENCRYPTION_KEY`, data encrypted with it cannot be read, whatever else you restore.

## 2. Honest RPO and RTO on free plans

- **RPO (how much data you can lose).** Inside the last 6 hours: close to zero (restore to the minute before the incident). Older than 6 hours: back to your **last dump or branch**. Nothing is scheduled, so today that means "whenever you last ran it". Run the monthly drill and the dump in section 4 and your RPO beyond 6 hours is about **a month**. Say so to hospitals if they ask.
- **RTO (how long to be back).** The machine work is small. Measured on a local rehearsal (seeded database, 86 tables, about 3,600 rows, 0.9 MB dump): restore **2 seconds**, API start **4 seconds**, full verify **2 seconds**. Real Neon will add the network: the 2026-12-14 drill took 44 s to dump 0.6 MB over the internet. The manual steps dominate: creating the new database or branch, changing two environment variables on Render, redeploying (a free Render deploy takes a few minutes), and checking. **Plan for 30 to 60 minutes for a calm, practised restore, and up to a few hours the first time you do it for real.** Practising is what moves you from the second number to the first.
- These numbers grow with data. Re-run the drill after the database passes 100 MB and write the new timings down.

## 3. The drill tool

`scripts/restore-drill.mjs` (plain Node, no installs beyond the repo's own). It takes a dump, restores it into a **new scratch database on your own machine**, compares it to the source, and boots the API on it.

| Command | What it does |
|---|---|
| `backup` | `pg_dump` of the source (read-only) into `./drill-output/` (git-ignored, owner-only permissions). Prints size, time, sha256. Never prints the connection string. |
| `restore` | Restores the newest dump into a brand new database named `restore_drill_<timestamp>`. Refuses a target that is not your own machine, or is the same host as the source, unless you pass `--i-know`. Never drops anything it did not create. |
| `verify` | PASS/FAIL table: same tables, same row count in every table, same newest created/updated times, same content checksum for reference tables (medication registry, hospital stock), same migration history, and `prisma migrate status` says up to date. Prints names and counts only. |
| `smoke` | Starts the API from this repo against a throwaway copy of the restored database, on a free port, with random throwaway secrets and a minimal environment (no Redis, e-mail, SMS or storage keys, and your `.env` is not read). Checks `/api/health/ready` and one demo login if the demo users exist (skipped otherwise). Stops it afterwards. |
| `cleanup` | Lists, then drops, only the scratch databases the drill created. Add `--dumps` to delete the dump files as well. |
| `all` | backup, restore, verify, smoke, then timings, an RTO estimate and an RPO note. Add `--report` to write a markdown report (no secrets) into `drill-output/`. |

Needs PostgreSQL client tools (`pg_dump`, `pg_restore`, `psql`) at least as new as the server. Neon runs PostgreSQL 17; if yours are older, add `DRILL_PG_DOCKER_IMAGE=postgres:17` (needs Docker). The default restore target is the local Docker container `evuze-pg`; set `DRILL_TARGET_URL` for another local server.

### Example run (local rehearsal, 2026-12-28)

Seeded scratch source, PostgreSQL 16 to PostgreSQL 16, same machine, no network:

```
backup: ok          dump 0.2 s (0.4 s more to record table counts), 868 KB
restore: ok in 2.1 s
VERIFY: PASS        86 tables, 3579 rows, 24 migrations (last: 20261230120000_appointment_reminders)
SMOKE: PASS         API ready after 3.7 s, /api/health/ready ok, demo login HTTP 200
TIMINGS: restore 2.1 s, verify 2.0 s, smoke 3.7 s, total 8.9 s
```

Deliberate failures, both detected:

```
Restored copy damaged (a table dropped, 3 rows deleted):
VERIFY: FAIL
  FAIL  Same list of tables                missing: hospital_drug_stock
  FAIL  Same number of rows in every table medication_registry: backup had 2400, restored has 2397
  FAIL  Content checksum of reference tables  content differs in: medication_registry, hospital_drug_stock

Truncated dump file:
pg_restore: error: could not read from input file: end of file     (restore stops, exit code 1)
```

An earlier, longer-running version spent 44 s on verify because it asked the database one question per table; it now asks once. If your own run is slow, the network is the reason.

## 4. Monthly drill: 20-minute checklist

Do this on the first Monday of the month. Everything runs on **your own computer**. Connection strings stay in your shell; they are never typed into a file, chat, or ticket. Replace nothing in the commands below except where it says so.

1. **Make a source to test.** In the Neon console, create a branch from the production branch: *Branches > Create branch*, choose **a past time** (for example one hour ago, to prove point-in-time works) or the existing backup branch. Name it `drill-<date>`. Copy that **branch's** direct (not pooled) connection string.
2. **Put it in your shell only** (a leading space keeps it out of shell history in most setups, or use `read -s`):
   ```bash
   read -rs DRILL_SOURCE_URL && export DRILL_SOURCE_URL   # paste the branch URL, press Enter
   ```
3. **Start the local scratch server and get the repo ready:**
   ```bash
   docker start evuze-pg
   cd back-end && npm ci && npx prisma generate
   ```
4. **Run the drill** (add `DRILL_PG_DOCKER_IMAGE=postgres:17` in front if `pg_dump` complains about a version mismatch):
   ```bash
   node scripts/restore-drill.mjs all --report
   ```
   Expect `VERIFY: PASS` and `SMOKE: PASS`. The report is in `drill-output/report-*.md`.
5. **Read the result.** Any `FAIL` line means this backup is not proven: stop and investigate before relying on it. A "live source has changed" note is normal for a branch of a busy database.
6. **Write down** the date, dump size, dump time, restore time and PASS/FAIL (add a line to the drill records in [BACKUPS.md](BACKUPS.md)).
7. **Clean up** (drops only what the drill created, then deletes the dumps) and remove the Neon branch:
   ```bash
   node scripts/restore-drill.mjs cleanup --dumps
   unset DRILL_SOURCE_URL
   ```
   Delete the `drill-<date>` branch in the Neon console (keep your named backup branch).
8. **Check the plan limits** (30 seconds): Neon console > Settings > Storage shows the history window; confirm storage is well under 1 GB and branch count under 10.
9. **Keep one real dump** if you want a copy outside Neon: run step 4 with `backup` only against the production **direct** URL, encrypt the file (see [BACKUPS.md](BACKUPS.md), "Encryption at rest"), store it away from this computer, and delete the plain copy.

## 5. A real disaster on Neon

Stay calm and **do not touch the damaged database first**. Write the time you think the damage happened.

1. **Stop the bleeding.** If bad data is still being written, scale or suspend the Render service (Dashboard > service > Suspend). A paused API is better than a corrupted database.
2. **Within 6 hours of the damage?** In the Neon console use *Restore* (instant restore) on the production branch to a time just before the damage, **or** create a new branch from that past time and compare it with production. The branch route is safer: nothing is overwritten, and you can inspect it first.
3. **Older than 6 hours?** Use the newest of: your latest dump, or the backup branch. Create a new Neon branch/database for it. For a dump: `pg_restore --no-owner --no-privileges --dbname "$NEW_DIRECT_URL" <dump>` (use the `postgres:17` image if your client is older), then `npx prisma migrate deploy` against it (no-op when current; applies newer migrations).
4. **Prove it before pointing at it.** Run `verify` and `smoke` against the candidate using the drill tool (restore the dump locally first if you have the file), or at least check row counts of `users` and `appointments` by eye.
5. **Repoint.** If you restored in place, nothing to change. If you made a new branch or database: on Render set **both** `DATABASE_URL` (the pooled string) **and** `DIRECT_URL` (the direct string) to the new branch's values, **save**, and **redeploy**.
6. **Check.** `GET /api/health/ready` returns ok; log in as a real user; open `GET /api/system-admin/setup-check` and confirm the flags look as before.
7. **Tell people.** Everything written between the restore point and the incident is lost. Tell affected hospitals and pharmacies the time window. Record what happened (section 8).
8. **Afterwards.** Keep the damaged branch for a few days for forensics, then delete it. Run a drill the same week.

## 6. Restoring R2 documents

Documents are objects in R2; the database holds references to them. If objects are deleted:

1. If you have bucket locks or your own copy: copy the objects back to the same keys (same bucket, same key names; the database references keys).
2. If you have neither: the files are gone. Re-request them from the uploader, and mark affected records. Cloudflare support cannot undelete objects.
3. After any restore of the database to an earlier time, documents uploaded after that time exist in R2 but have no database row. They are harmless and can be cleaned later.

Protect them now (about 15 minutes in the Cloudflare dashboard, no cost on the free tier within its limits): add a **bucket lock** rule on the documents prefix (for example 30 days) so nothing can be deleted or overwritten quickly, and keep a periodic copy of the bucket on your own disk with `rclone sync` using a **read-only** R2 token held in your shell. Confirm in the dashboard that your account offers these before relying on them.

## 7. Secrets

- Keep **two copies** of every production secret outside Render: in your password manager, and printed or offline for the three that cannot be regenerated: `ENCRYPTION_KEY`, the database owner password, and the R2 keys. Without `ENCRYPTION_KEY`, encrypted fields are unreadable even after a perfect restore.
- `JWT_SECRET` / `JWT_REFRESH_SECRET` can be regenerated at any time; doing so logs everyone out, which is the right response to a suspected leak.
- Database passwords and R2 keys: rotate in the vendor console, then update Render and redeploy.
- Never paste a connection string into a chat, ticket, commit, or this repository. The drill tool reads them only from environment variables and never prints them.
- If a backup file might have been seen by someone else, treat it as a data breach: it contains patient data.

## 8. Incident checklist

- [ ] Note the time you noticed it and your best estimate of when it started.
- [ ] Stop further writes if the damage is still happening (suspend the API).
- [ ] Do not delete or "fix" anything in the damaged database yet.
- [ ] Choose the recovery source: Neon restore (under 6 hours), backup branch, or newest dump.
- [ ] Restore into a **new** place, verify, then repoint (`DATABASE_URL` **and** `DIRECT_URL`) and redeploy.
- [ ] Check readiness, one login, one read, `setup-check`.
- [ ] Tell affected hospitals and pharmacies what window of data is lost.
- [ ] If personal data may have been exposed, follow your legal duty to notify.
- [ ] Write a short note: what happened, how long it took, what you lost, what you will change. Add the timings to the drill records.

## 9. What changes on a paid plan

- **Neon paid plans** give a longer history window (days rather than 6 hours) and scheduled backups/snapshots, which moves RPO from "a month" to "minutes inside the window". Check the current numbers on Neon's plans page; they change.
- **Cloudflare R2** stays cheap beyond the free tier; a second bucket for backup copies (write-only token, lifecycle rule) is the natural home for encrypted dumps.
- **Render paid** removes cold starts and makes redeploys faster, which shortens RTO a little. It does not change what is backed up.
- At that point also schedule the backup (see the proposal in [BACKUPS.md](BACKUPS.md)) and keep the monthly drill: a backup that is never restored is a hope, not a backup.

## 10. Not yet tested against real Neon

The drill has been rehearsed locally (PostgreSQL 16 to 16). Not yet tried against a real Neon branch with this tool: the `DRILL_PG_DOCKER_IMAGE=postgres:17` path, SSL (`sslmode=require`) on the source, timing over the internet, and any Neon-specific roles/extensions reported by `pg_restore`. The first monthly run is that test: write what you see into the drill records.
