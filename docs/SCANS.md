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
- Send a scan to a pharmacy branch as a prescription request: see `docs/RX-ORDERING.md` (`POST /prescription-requests`).
- `PATCH /scans/:id/link` `{ prescriptionId }` (owner, own prescription only).
- `DELETE /scans/:id` (owner): soft delete plus object removal.

Keys and signed URLs are never logged.

## Account deletion (`DELETE /patients/me`)

Deleting a patient account deletes that patient's prescription scans: the stored objects and the `prescription_scans` rows. Storage here is R2/S3 only (there is no local-storage backend).

Order of operations, designed so a storage failure never undoes the account deletion or leaves a row pointing at nothing:

1. In the same transaction as the anonymisation, every scan row of the patient is soft-deleted (`deletedAt = now`), so it is unreachable immediately.
2. After the transaction commits, each object is removed from storage. **Only when the object is gone is its row hard-deleted.**
3. If an object removal fails (or storage is unconfigured), the row stays soft-deleted with its key. The error is logged as counts and error names only, never keys. The request still succeeds.
4. The daily `GrowthCleanupService` job (03:30) retries soft-deleted scans older than 10 minutes (batch of 200) the same way. A repeat `DELETE /patients/me` retries leftovers too. S3 `DeleteObject` is idempotent, so a missing object counts as gone. This also covers `DELETE /scans/:id` whose object removal failed.

A prescription that references a scan keeps working: the link lives on the scan row (`PrescriptionScan.prescriptionId`, nullable), so deleting the scan leaves the prescription, its orders and invoices intact; `ScanIdempotencyKey` rows cascade; typed line items remain the source of truth. Other patients' scans are untouched.

### Inline images in `prescriptions.fileUrl` (cleared on deletion)

`prescriptions.fileUrl` holds a base64 data URI. It is not only legacy: `POST /upload/prescription` still returns a data URI and the web patient checkout stores it with `POST /prescriptions`. Account deletion therefore clears it in the same transaction as the anonymisation, for **every prescription of the patient**:

- `prescriptions.fileUrl`, `fileName`, `fileType` -> `NULL`
- `orders.prescriptionImageUrl` -> `NULL` (column exists but nothing in `src/` writes or reads it)

Kept on purpose: typed line items (`prescription_medications`), `extractedMedications`, status, diagnosis/notes, orders, invoices (health-record retention; they are tied to the anonymous patient record). Not touched: `diagnostic_orders.fileUrl` and `lab_result_revisions.fileUrl` (lab results written by staff, clinical records, not patient uploads).

**Why nulling is safe (readers of `fileUrl`, checked 21 Dec):**

- Back-end: only `PrescriptionsService.create` / `staffDirectUpload` use it, and they pass the DTO value (not the stored column) to the optional Gemini read, which runs once at creation. No back-end code re-reads the stored column. `GET /prescriptions/my-prescriptions`, `/branch`, `/:id`, and `GET /orders` (branch list, `prescription.fileUrl`) just return it.
- Web (pharmacy_front): `staff/prescriptions`, `branch/prescriptions`, `patient/orders` and the order workbench render it only behind `fileUrl &&` guards, so `null` shows no preview/link. Mobile (`evuze_api` `Prescription.fileUrl`) is a nullable `String?`.
- Typed line items stay the source of truth for dispensing; a pharmacist working an open prescription of a deleted patient loses only the picture, not the items.

Proven on a scratch DB with the built app: deleting a patient nulled their prescription `fileUrl`/`fileName`/`fileType` and order `prescriptionImageUrl`, other patients' values were untouched.

Limitation: other copies (database backups, the Gemini request already made) are outside this endpoint.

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
