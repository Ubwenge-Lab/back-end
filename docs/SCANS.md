# Prescription scans (Cloudflare R2)

A scan belongs to the **patient**. Typed prescription line items stay the source of truth; there is no OCR/VLM. Bytes live in a private R2 bucket, never in PostgreSQL. Table: `prescription_scans` (`PrescriptionScan`: patientId, optional prescriptionId, uploadedByUserId, objectKey, mimeType, sizeBytes, sha256, deletedAt).

## Configuration

| Variable | Notes |
| --- | --- |
| `R2_ACCOUNT_ID` | endpoint is `https://<id>.r2.cloudflarestorage.com`, region `auto`, SigV4 |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 API token with Object Read & Write on the bucket |
| `R2_BUCKET` | private bucket |
| `R2_ENDPOINT` | optional override (MinIO / S3Mock in tests) |
| `SCAN_STORAGE=r2` | optional flag: when set, boot fails unless the R2 variables are present |

Without configuration every scan upload answers **503** (no database fallback). `/ready` is unchanged.

## Endpoints (all JWT)

- `POST /scans` multipart `file` (+ `prescriptionId`). Max 8 MB; PDF, JPEG, PNG, WebP checked by magic bytes (header and filename ignored). Key `scans/<patientId>/<uuid>`. Patients upload for themselves; staff (pharmacist, cashier, branch manager, nurse, doctor, hospital admin) must pass a `prescriptionId` they can already read, which fixes the patient and tenant.
- `GET /scans/mine` (patient), `GET /scans/prescription/:id` (anyone who may read that prescription).
- `GET /scans/:id/url` returns `{ url, mimeType, expiresInSeconds: 300 }` for the owner, the uploader, or anyone allowed by `PrescriptionsService.findByIdForCaller` on the linked prescription (prescribing doctor, same-hospital staff, pharmacy with a dispensing/order link, admins). 403 otherwise.
- `PATCH /scans/:id/link` `{ prescriptionId }` (owner, own prescription only).
- `DELETE /scans/:id` (owner): soft delete plus object removal.

Keys and signed URLs are never logged.

## Legacy base64 scans

`prescriptions.fileUrl` held data URIs. Migrate with a script (dry run is the default):

```bash
npx ts-node scripts/migrate-scans-to-r2.ts                  # counts only
npx ts-node scripts/migrate-scans-to-r2.ts --apply          # upload + create rows (idempotent by sha256)
npx ts-node scripts/migrate-scans-to-r2.ts --apply --clear  # also null fileUrl of migrated rows
```

Run it against a shared database only deliberately, with a backup, after the bucket works. Entries that are not PDF/JPEG/PNG/WebP or exceed 8 MB are reported as `skippedInvalid` and left untouched.

## Tests

Unit: `src/scans/*.spec.ts`. Opt-in e2e `test/scans-r2.e2e-spec.ts` runs only when `R2_TEST_ENDPOINT` (plus `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) points at an S3-compatible server with an existing bucket; it is not part of the CI smoke trio.
