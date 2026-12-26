# Legacy documents: out of the database, into document storage

Decision (owner, 25 Dec 2026): files live in object storage (Cloudflare R2 today, an in-country server later) behind the `DocumentStorage` adapter with provider-neutral keys, **not** in Postgres. New verification documents already do this. This page covers the older base64 documents.

## Where base64 documents live today
Each column below has a nullable sibling `<column>StorageKey` (object key). Reads prefer the key and fall back to the old column.

| Table (model) | Columns | Notes |
|---|---|---|
| hospitals | rdbCertificate, pharmacyLicense, businessRegistration | registration documents |
| pharmacies | rdbCertificate, pharmacyLicense, businessRegistration | registration documents |
| branches | pharmacyLicense, licenseUrl | branch licence |
| prescriptions | fileUrl | prescription image/PDF |
| orders | prescriptionImageUrl | |
| diagnostic_orders | fileUrl | data URI, or an app-encrypted envelope (`hex:hex`) written by lab results |
| lab_result_revisions | fileUrl | same as above |
| leave_requests | attachmentUrl | |

Not moved (separate decision): `Medication.imageUrl`, `Pharmacy.logoUrl`, `Doctor.signatureUrl` (small images shown in lists), `Prescription.qrCodeUrl` (a small generated QR code, not an upload) and `Referral.emrPdfFileUrl` (a path, not a blob). Audit of the schema (every String field named like url/image/photo/avatar/logo/signature/file/document/licence/certificate/attachment/pdf/scan): there are **no** user avatar or profile photo columns, and no `Bytes` columns holding documents. The 13 columns above are every inline document column; the `legacy-documents.spec.ts` guard fails if a new one appears without being registered. Verification documents and scans already live in storage.

Counts, per column (replace table/column; all 13 are covered by `--report` below):
```sql
SELECT count(*) FILTER (WHERE "pharmacyLicense" <> '' AND "pharmacyLicenseStorageKey" IS NULL) AS legacy_only,
       count(*) FILTER (WHERE "pharmacyLicenseStorageKey" IS NOT NULL AND coalesce("pharmacyLicense",'') = '') AS storage_only,
       count(*) FILTER (WHERE "pharmacyLicense" <> '' AND "pharmacyLicenseStorageKey" IS NOT NULL) AS both
FROM hospitals;
```

Encrypted diagnostic envelopes are stored **as they are** (content type `application/x-evuze-opaque`), so the existing encryption stays in force and nothing becomes readable that was not before.

## How reads work now
The Prisma extension (`src/prisma/prisma.extension.ts`, helpers in `src/common/legacy-documents/`) selects the key next to any selected legacy column and, when a key is present, rebuilds the **same value** the column used to hold (`data:<type>;base64,...`) from storage. API responses keep their shape; storage keys are never returned. If the key is set but storage is unreachable, the legacy value is returned if it still exists; otherwise the field is empty and a warning is logged.
Writing a new value into a legacy column clears the stale key (the old object is left for clean-up). Deleting a patient account deletes the prescription and order objects too.

New uploads (`/upload/*`) now go straight to storage when it is configured and return a signed reference that the document fields accept in place of a data URI (see docs/UPLOADS.md); without storage they still return a data URI. Rows written before that, or by clients that send data URIs, still land in the database; the migration script is safe to re-run for them.

`/upload/*` now checks magic numbers (PDF, JPEG, PNG, WebP; DICOM only on the diagnostic route). A renamed executable or HTML page, or a file whose bytes contradict its declared type, gets 400; the data URI carries the type the bytes prove.

## Migration script
`scripts/migrate-legacy-documents.ts`. Each step is a separate run; every run is safe to stop and repeat.

| Flag | Meaning |
|---|---|
| `--report` | read only: per column, rows with **legacy only / storage only / both / none** |
| (default) | dry run: candidate rows and approximate size per column; writes nothing |
| `--apply --confirm-host=<db host>` | copy: decode, sniff the type, upload, read back, compare SHA-256, then set the key only if the row still holds exactly the copied value. Legacy value untouched. Only rows without a key are picked up, so a re-run resumes where it stopped |
| `--finalize` | (with `--apply`) re-read each object, compare SHA-256 with the legacy value, only then set the legacy column to NULL. Without `--apply` it only counts |
| `--limit=N` | stop after N rows in this run (across columns) |
| `--batch-size=N` | rows fetched per query (default 10, max 100); rows are processed one at a time, so memory stays small |
| `--only=Model.column[,...]` | restrict to listed targets (unknown names are refused) |
| `--storage=fs --fs-dir=<dir>` | write to a local directory instead of R2: rehearsal on a scratch database only |

Safeguards: `--apply` is refused unless `--confirm-host` equals the host of `DATABASE_URL`; before touching rows it checks that every `<column>StorageKey` column exists (otherwise: run `npx prisma migrate deploy`) and does a write/read/delete probe against the storage. Only counts and row ids are printed, never content, keys, URLs or credentials. Skipped rows (plain URLs, unrecognised types) are counted by reason; mismatches and failures are listed by row id and give exit code 1.

### Environment (names only)
`DATABASE_URL`, `DIRECT_URL`, and for R2: `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `DOCUMENT_R2_BUCKET` (falls back to `R2_BUCKET`).

## Owner runbook (staging, then production)
Run these in your own terminal. Never paste values into chat or files.

1. **Backup first (free).** Neon console, project, Branches, create a branch of the staging branch (name it e.g. `pre-doc-migration`). That is a copy-on-write snapshot. Alternative: `pg_dump "$DIRECT_URL" -Fc -f pre-doc-migration.dump` (docs/BACKUPS.md).
2. **Set the variables in the shell** (copy the values from the Render dashboard of the API service and the Cloudflare R2 page; the shell history should not keep them: start the line with a space or use `set +o history`):
   ```bash
   export DATABASE_URL='...'      # staging database (pooled is fine)
   export DIRECT_URL='...'        # staging database (direct)
   export R2_ACCOUNT_ID='...'     # or R2_ENDPOINT
   export R2_ACCESS_KEY_ID='...'
   export R2_SECRET_ACCESS_KEY='...'
   export DOCUMENT_R2_BUCKET='...'
   ```
3. **Fresh client and migrations** (a stale Prisma client caused an error before):
   ```bash
   cd back-end && git pull && npm ci
   npx prisma generate
   npx prisma migrate deploy      # no-op when already deployed
   ```
4. **Look, then copy in steps**
   ```bash
   S="npx ts-node scripts/migrate-legacy-documents.ts"
   $S --report                                     # what exists today
   $S                                              # dry run (sizes)
   H=<host part of DATABASE_URL>
   $S --apply --confirm-host=$H --limit=20         # first 20 rows
   $S --report                                     # "both" should now be 20 or more
   $S --apply --confirm-host=$H                    # everything else (re-run if interrupted)
   $S --report                                     # legacy only should be 0 (except skipped rows)
   ```
5. **Verify in the app** (open a migrated licence, prescription, lab result, leave attachment on staging). Then clear the database copies:
   ```bash
   $S --finalize                                   # counts only
   $S --finalize --apply --confirm-host=$H
   $S --report                                     # storage only = migrated, both should be 0
   ```
   Disk is reclaimed by the provider or `VACUUM FULL` (run in a quiet period).
6. **Rollback.** Before `--finalize` nothing was removed from the database, so there is nothing to undo (the keys can stay; reads fall back to the legacy value if an object is ever unreachable). After `--finalize`: restore from the Neon branch (Branches, restore/reset to `pre-doc-migration`) or `pg_restore`; the objects in R2 can stay.

## New uploads
`POST /upload/*` writes objects directly when storage is configured (docs/UPLOADS.md), so the numbers in `--report` only fall: run the script again after clients switch to references to pick up the last legacy rows.

## Residual risks
- Objects are plaintext in the bucket (R2 encrypts at rest at the provider). Application-level encryption of objects is F-24.
- Old objects of replaced documents are not deleted automatically.
- A read of a migrated document costs an object-store round trip; lists that include many migrated documents are slower than the old column read. Switching clients to short-lived signed URLs removes that cost (follow-up with web/mobile).
