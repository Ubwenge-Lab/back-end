# Backups and restore drill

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
