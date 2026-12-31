# Backups and restore drill

See also [BACKUP-AND-RESTORE.md](BACKUP-AND-RESTORE.md) (owner runbook and the `scripts/restore-drill.mjs` drill tool).

Scope: the staging/production PostgreSQL database (Neon). Redis holds only cache and queues and is not backed up.

## What Neon gives us

- **Point-in-time restore (PITR)** inside a limited history window. On the free plan the window is short (a few hours; it was 6 hours when this was written, confirm the current number in the Neon console under Settings > Storage). Restores are done by branching from a past timestamp or by the console "Restore" action.
- **Branching** (copy-on-write): useful to take an instant copy before a risky migration and to restore a past state into a new branch without touching the live one.
- Storage durability of the platform itself.

## What Neon does not give us on the free plan

- No retention beyond the short window: an accidental delete noticed the next day is not recoverable by PITR.
- No copy that lives outside Neon. If the Neon project or account is lost, everything is lost.

So we take our own **logical backups** and keep them elsewhere.

## Objectives (honest numbers)

| | Target today (free plan) | Notes |
|---|---|---|
| RPO (data we can lose) | Inside the PITR window: seconds. Beyond it: up to the age of the last logical dump (24h if the daily job below runs, otherwise unbounded). | The daily job is not scheduled yet; until it is, RPO beyond the PITR window is "whenever someone last ran the script". |
| RTO (time to be back) | Roughly 15-30 minutes for the current data size, plus the time to repoint `DATABASE_URL`/`DIRECT_URL` and restart the API. | Measured: restore of the 0.6 MB dump took 4 seconds. This will grow with data. |

Revisit both numbers when the first paying hospital goes live, and consider a paid Neon plan (longer PITR) at that point.

## Logical backup

```bash
set -a; . ./.env.neon; set +a          # provides DIRECT_URL (direct endpoint, not the pooler)
scripts/backup-db.sh "$HOME/evuze-backups"
```

`scripts/backup-db.sh <output-dir>` runs `pg_dump --format=custom --no-owner --no-privileges` from `DIRECT_URL`, writes `evuze-<UTC timestamp>.dump` with mode 600, and prints the path. It is read-only on the source and refuses any output directory inside a git work tree (dumps contain patient data and must never be committed).

Client version: `pg_dump` must be at least the server's major version. Neon runs PostgreSQL 17 while many machines have 16. Set `PG_DOCKER_IMAGE=postgres:17` and the script runs `pg_dump` from that image (`--network host`, files written as your user).

## Restore drill

```bash
createdb ... restore_drill_db    # or: docker exec evuze-pg psql -U evuze -d postgres -c "create database restore_drill_db"
PG_DOCKER_IMAGE=postgres:17 SOURCE_URL="$DIRECT_URL" \
  scripts/restore-drill.sh <dump> postgresql://evuze:evuze_local_only@localhost:5433/restore_drill_db
```

`scripts/restore-drill.sh <dump> <scratch-url>` refuses a non-empty database or a managed host, restores the dump, prints row counts for `users`, `medication_registry`, `hospital_drug_stock`, `appointments` (and the source's counts when `SOURCE_URL` is given), and runs
`prisma migrate diff --from-url <scratch> --to-schema-datamodel src/prisma/schema.prisma --exit-code`, failing when the restored schema differs from the code. Run it from a checkout that has `npm ci` done.

A PG17 dump restored into a PG16 server emits `SET transaction_timeout`, which PG16 rejects; the script ignores that single error and fails on any other.

### Drill record, 2026-12-14 (staging Neon, PG 17.12 into local PG 16.16)

| Step | Result |
|---|---|
| Dump (pg_dump 17 via docker, over the internet) | 44 s, 572 KB |
| Restore into empty `restore_drill_db` | 4 s |
| Whole drill script including source counts and drift check | 27 s |
| users | 138 restored / 138 source |
| medication_registry | 2400 / 2400 |
| hospital_drug_stock | 24 / 24 |
| appointments | 65 / 65 |
| `prisma migrate diff ... --exit-code` | No difference detected |

The dump file and scratch database were deleted afterwards.

### Drill record, 2026-12-17 (local scratch end-to-end, PG 16.16 to PG 16.16)

Source: a seeded scratch database (migrations applied with `migrate deploy`, then `npm run seed`), not Neon. Commands exactly as run:

```bash
export PGPASSWORD=...   # the evuze-pg container password (see `docker inspect`; not stored in the repo)
docker start evuze-pg
docker exec evuze-pg psql -U evuze -d postgres -c "create database scratch_restore"

SRC=postgresql://evuze:<password>@localhost:5433/scratch_source
DIRECT_URL=$SRC scripts/backup-db.sh "$HOME/scratch-dumps"        # outside any git work tree
SOURCE_URL=$SRC scripts/restore-drill.sh "$HOME/scratch-dumps/evuze-<ts>.dump" \
  postgresql://evuze:<password>@localhost:5433/scratch_restore

docker exec evuze-pg psql -U evuze -d postgres -c "drop database scratch_restore"
rm -f "$HOME/scratch-dumps/evuze-<ts>.dump"
```

| Step | Result |
|---|---|
| Dump (local pg_dump 16, no Docker image needed for a PG16 source) | under 1 s, 572 KB, file mode 600 |
| Restore into empty database | 2 s |
| users / medication_registry / hospital_drug_stock / appointments | 138/138, 2400/2400, 24/24, 65/65 (restored/source) |
| `_prisma_migrations` rows applied | 4 (all migrations present after restore) |
| `prisma migrate diff ... --exit-code` | No difference detected |
| Second restore into the now non-empty database | refused ("scratch database is not empty") |
| Dump into a directory inside a git repo | refused |

This proves the scripts and the restore path; it does not measure Neon over the network (see the 2026-12-14 record for that).

### Restoring after a real loss (outline)

1. Do not touch the damaged database yet. If it is still inside the Neon PITR window, prefer a Neon restore/branch from a timestamp before the incident and compare.
2. Otherwise create a NEW empty Neon database/branch (or project), restore the newest dump into it with `pg_restore --no-owner --no-privileges --dbname <new url> <dump>` (use the postgres:17 image when the dump came from Neon 17).
3. Run `npx prisma migrate deploy` against it: it is a no-op when the dump is current and applies any newer migrations otherwise.
4. Run `scripts/restore-drill.sh`-style checks by hand (counts, `prisma migrate diff --exit-code`).
5. Change `DATABASE_URL` / `DIRECT_URL` on Render to the new database and redeploy. Anything written after the dump timestamp is lost; tell the affected hospitals/pharmacies.

### Monthly drill checklist

1. Take a fresh dump with `scripts/backup-db.sh` (outside the repo).
2. Create an empty scratch database (never a shared or live one).
3. Run `scripts/restore-drill.sh` with `SOURCE_URL` set; confirm counts match (small differences are expected only if writes happened between dump and count) and that the drift check passes.
4. Record date, dump size, dump time, restore time and any anomaly in this file's drill record.
5. Smoke the API against the scratch database for one login and one read (optional but recommended each quarter).
6. Delete the dump (or confirm the retained copy is encrypted, see below) and drop the scratch database.
7. Check the Neon console: PITR window length and that the project is still on the expected plan.

## Where dumps live

- Never in a git repository, never on a shared drive unencrypted, never attached to tickets or chat.
- Until object storage exists: encrypted file on an owner-controlled machine, one copy offline.
- Once Cloudflare R2 exists: a private bucket dedicated to backups, written by a write-only token, with a lifecycle rule (suggested: 30 daily, 12 monthly) and no public access. R2 is not set up yet; nothing in this repo assumes it.

## Encryption at rest

A custom-format dump is not encrypted. Encrypt before it leaves the machine that made it:

```bash
age -r <recipient-public-key> -o evuze-<ts>.dump.age evuze-<ts>.dump && shred -u evuze-<ts>.dump
# restore side
age -d -i key.txt evuze-<ts>.dump.age > evuze-<ts>.dump
```

(`gpg --symmetric --cipher-algo AES256` also works.) Keep the private key or passphrase in the password manager, separate from the bucket. R2 also encrypts objects at rest server-side, but client-side encryption is what protects against a leaked token.


## Proposal: scheduled backups (NOT implemented; nothing here is enabled)

Today nothing runs `scripts/backup-db.sh` on a schedule, so the real RPO beyond Neon's PITR window is "whenever someone last ran it". A minimal, low-cost option is a GitHub Actions scheduled workflow. It needs one thing only the owner can do: add repository secrets. Sketch (a proposal to review, not a file in `.github/workflows`):

```yaml
name: nightly-db-backup
on:
  schedule: [{ cron: '0 2 * * *' }]   # 02:00 UTC
  workflow_dispatch: {}
permissions: { contents: read }
jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<pinned SHA>      # the Semgrep gate requires pinned action SHAs
      - name: Dump (read-only role, PG17 client)
        env: { DIRECT_URL: ${{ secrets.BACKUP_DATABASE_URL }} }
        run: PG_DOCKER_IMAGE=postgres:17 scripts/backup-db.sh "$RUNNER_TEMP/out"
      - name: Encrypt (age, public key only)
        run: |
          sudo apt-get install -y age
          age -r "${{ secrets.BACKUP_AGE_PUBLIC_KEY }}" -o "$RUNNER_TEMP/out/db.dump.age" "$RUNNER_TEMP"/out/evuze-*.dump
          rm -f "$RUNNER_TEMP"/out/evuze-*.dump
      - uses: actions/upload-artifact@<pinned SHA>
        with: { name: db-backup, path: '${{ runner.temp }}/out/db.dump.age', retention-days: 14 }
```

Notes on the proposal:

- Only the encrypted file is ever uploaded; the dump itself never leaves the runner and the private age key is never in GitHub. Repository artifacts are visible to everyone with repo read access, which is acceptable only because the file is encrypted.
- `backup-db.sh` refuses to write inside a git work tree. The runner temp directory is outside the checkout, so it passes.
- Retention of 14 days by artifact expiry gives a 14-day RPO ladder; longer retention or off-GitHub storage (a private R2 bucket with a write-only token) is the better long-term home, see "Where dumps live".
- Free-plan Neon compute hours: a 1 minute dump per day is negligible, but a pooled/direct connection counts as activity; use the DIRECT endpoint.
- A scheduled workflow is disabled by GitHub after 60 days without repository activity; someone must watch for that, and the job should fail loudly (default) so a missed run is visible.

### What the owner has to do

1. In Neon, create a read-only role for backups (for example `backup_ro` with `GRANT pg_read_all_data TO backup_ro`; untested on Neon from this repo) and note its DIRECT (non-pooled) connection string.
2. Generate an age key pair on an owner machine (`age-keygen -o key.txt`); keep `key.txt` in the password manager, never in GitHub.
3. Add two repository secrets: `BACKUP_DATABASE_URL` (the read-only direct URL) and `BACKUP_AGE_PUBLIC_KEY` (the public key line). Then ask for the workflow to be added in a reviewed PR.
4. Open the Neon console (Settings > Storage) and write the real PITR window for the current plan into this file. The only figure in the repo is "6 hours on the free plan", which was never confirmed from the console and is not verified here.
5. Decide whether a paid Neon plan (longer PITR) or a private R2 backup bucket is wanted before the first paying hospital goes live.
6. Do one restore drill from a dump taken from Neon itself with the new schedule in place, and record it above.
