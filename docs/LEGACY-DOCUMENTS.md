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

Not moved (separate decision): `Medication.imageUrl`, `Pharmacy.logoUrl`, `Doctor.signatureUrl` (small images shown in lists) and `Referral.emrPdfFileUrl` (a path, not a blob). No other table stores staff documents inline.

Encrypted diagnostic envelopes are stored **as they are** (content type `application/x-evuze-opaque`), so the existing encryption stays in force and nothing becomes readable that was not before.

## How reads work now
The Prisma extension (`src/prisma/prisma.extension.ts`, helpers in `src/common/legacy-documents/`) selects the key next to any selected legacy column and, when a key is present, rebuilds the **same value** the column used to hold (`data:<type>;base64,...`) from storage. API responses keep their shape; storage keys are never returned. If the key is set but storage is unreachable, the legacy value is returned if it still exists; otherwise the field is empty and a warning is logged.
Writing a new value into a legacy column clears the stale key (the old object is left for clean-up). Deleting a patient account deletes the prescription and order objects too.

New uploads (`/upload/*`) now go straight to storage when it is configured and return a signed reference that the document fields accept in place of a data URI (see docs/UPLOADS.md); without storage they still return a data URI. Rows written before that, or by clients that send data URIs, still land in the database; the migration script is safe to re-run for them.

`/upload/*` now checks magic numbers (PDF, JPEG, PNG, WebP; DICOM only on the diagnostic route). A renamed executable or HTML page, or a file whose bytes contradict its declared type, gets 400; the data URI carries the type the bytes prove.

## Migration script
`scripts/migrate-legacy-documents.ts`, three steps, each a separate run:

1. **Dry run** (default; reads only; no storage needed): `npx ts-node scripts/migrate-legacy-documents.ts`
   Prints rows and approximate size per column.
2. **Copy** (fills the keys; legacy values untouched):
   `npx ts-node scripts/migrate-legacy-documents.ts --apply --confirm-host=<database host>`
   Per row: decode, sniff the type from the bytes, upload, read back, compare SHA-256, then set the key only if the row still holds exactly the copied value. Rows that are not a recognised PDF/JPEG/PNG/WebP (or are plain URLs) are skipped and counted; mismatches are listed by row id. Resumable and idempotent (only rows without a key are picked up).
3. **Finalize** (clears the legacy column): first spot-check the app (open a migrated licence/prescription), then
   `npx ts-node scripts/migrate-legacy-documents.ts --finalize --apply --confirm-host=<database host>`
   For every row it re-reads the object, compares its SHA-256 with the legacy value and only then sets the column to NULL. Run `--finalize` without `--apply` first to see the count.

Options: `--batch-size=N` (default 10, max 100), `--limit=N`, `--only=Model.column[,...]`. Content, keys and URLs are never printed; only counts and row ids. Environment: `DATABASE_URL`, and for R2 `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `DOCUMENT_R2_BUCKET`. `--storage=fs --fs-dir=<dir>` writes to a local directory for rehearsal on a scratch database only. The migration `20261228110000_legacy_document_storage_keys` (additive) must be deployed first. Take a backup (docs/BACKUPS.md) before step 3; the database gets smaller only after a `VACUUM FULL` (or when the provider reclaims space).

## Residual risks
- Objects are plaintext in the bucket (R2 encrypts at rest at the provider). Application-level encryption of objects is F-24.
- Old objects of replaced documents are not deleted automatically.
- A read of a migrated document costs an object-store round trip; lists that include many migrated documents are slower than the old column read. Switching clients to short-lived signed URLs removes that cost (follow-up with web/mobile).
