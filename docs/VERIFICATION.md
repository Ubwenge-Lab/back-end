# Document verification (Phase 0)

Pharmacies, hospitals and branches prove who they are by uploading documents. A SUPER_ADMIN reviews each one by hand (volumes are low). There are no registry lookups, no emails to agencies and no OCR.

> These files are personal data (owner ID or passport, licences). Read "Personal data" below before changing storage, retention or who can read them.

## Document slots

`VerificationDocType` (extensible enum): `NCSA_DATA_PROTECTION_CERT`, `RDB_FULL_REGISTRATION`, `RDB_CERTIFICATE`, `OWNER_ID_OR_PASSPORT`, `SECTOR_LICENCE` (with free-text `issuer` and `referenceNumber`), `OTHER`.

Which slots are required is one constant: `src/verification/verification.config.ts` (`REQUIRED_SLOTS`, `OPTIONAL_SLOTS`).

| Subject | Required | Optional |
| --- | --- | --- |
| PHARMACY | RDB_FULL_REGISTRATION, SECTOR_LICENCE (Rwanda FDA / pharmacy council / MOH), OWNER_ID_OR_PASSPORT | NCSA_DATA_PROTECTION_CERT, RDB_CERTIFICATE |
| HOSPITAL | same (SECTOR_LICENCE = MOH facility licence) | same |
| BRANCH | SECTOR_LICENCE | none; the other documents are inherited from the pharmacy |

To add a document type: add it to the enum in `schema.prisma`, add an additive migration (`ALTER TYPE ... ADD VALUE IF NOT EXISTS`), then list it in the config.

## Data model

* `verification_documents` (one row per file): `subjectType` (PHARMACY|HOSPITAL|BRANCH) + `subjectId` (polymorphic, no foreign key), `docType`, `status` (PENDING_REVIEW|ACCEPTED|REJECTED|EXPIRED), `storageKey`, `contentType`, `sizeBytes`, `issuer`, `referenceNumber`, `expiresAt`, `rejectionReason`, `uploadedByUserId`, `reviewedByUserId`, `reviewedAt`, `createdAt`.
* `pharmacies`, `hospitals`, `branches` gain `verificationStatus` (UNVERIFIED|PENDING_REVIEW|VERIFIED|REJECTED|EXPIRED), `verificationReason`, `verificationReviewedAt`, `verificationReviewedByUserId`.
* The old string fields (`rdbCertificate`, `pharmacyLicense`, `businessRegistration`, `licenseUrl`) keep working and are deprecated (sign-up now maps them onto the slots, see "Sign-up contract"). Nothing is deleted or migrated; the old base64 content is not moved by this change.

No file content is ever stored in the database, and there are no public URLs.

## Status rules

Subject `verificationStatus` is derived from the documents (`src/verification/verification-status.util.ts`):

1. VERIFIED: every required slot has an ACCEPTED document that has not expired (a branch also needs its pharmacy to be VERIFIED or already operating).
2. EXPIRED: a required document is past its `expiresAt`.
3. REJECTED: a required document was rejected (or the super admin rejected the subject).
4. PENDING_REVIEW: something is waiting for review.
5. UNVERIFIED: otherwise.

`verificationStatus` is separate from the operating gate. The existing `status` (PENDING/APPROVED/REJECTED, branch `branchStatus`) still decides whether an account can operate.

### Switching enforcement on

`ENFORCE_VERIFICATION_DOCS=true` makes NEW approvals (pharmacy, hospital, branch) require `verificationStatus = VERIFIED`; otherwise the approve call answers 409. Default is off so demo/seeded entities and staging keep working. Subjects that are already APPROVED are grandfathered: turning the flag on never revokes anyone. To switch on: set the variable in the host (Render) and redeploy.

## Storage

`DocumentStorage` (`src/verification/storage/document-storage.ts`): `put`, `getSignedUrl` (default 5 minutes, `DOCUMENT_URL_TTL_SECONDS`, clamped 30 s to 15 min), `delete`, `exists`, `isConfigured`.

* `R2DocumentStorage` (S3 API). Env: `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `DOCUMENT_R2_BUCKET` (falls back to `R2_BUCKET`). The bucket must be private (no public access, no custom domain).
* `InMemoryDocumentStorage`: test fake.
* Fails closed: if the variables are missing the upload and open endpoints answer `503 document storage is not configured`; everything else keeps working.
* Object keys: `verification/<subjectType>/<subjectId>/<docId>-<32 hex random>`. The original filename is never used.
* Content type comes from the file's magic bytes (PDF, JPEG, PNG, WebP only), never from the client. Max size 5 MB (`VERIFICATION_MAX_FILE_BYTES`).
* Never logged: file contents, signed URLs, credentials. Routes that return signed URLs send `Cache-Control: private, no-store`.

### Migrating off R2 to an in-country server

1. Implement `DocumentStorage` for the new provider (S3-compatible servers such as MinIO or Ceph can reuse the R2 class with a different `R2_ENDPOINT`).
2. Copy every object with the same key (`rclone sync` or `aws s3 sync` between the two endpoints). Keys are provider-neutral, so the database needs no change.
3. Check with `exists` over `SELECT storageKey FROM verification_documents`, switch the env, redeploy, then delete the R2 bucket contents.

## Retention and deletion

* Default: keep documents while the account is active, plus a configurable period after closure (proposal: 90 days for appeals), then delete the file and keep only the decision record (status, reviewer, date). The period is not enforced by code yet; it needs a legal answer first.
* Deleting a branch (existing path in `BranchesService`) deletes its documents and objects. Pharmacy and hospital deletion paths do not exist in the code today; when one is added it must call `VerificationService.deleteAllForSubject`.
* Applicants can delete or replace a document that is PENDING_REVIEW or REJECTED. ACCEPTED documents are kept.

## Who can see what

* The applicant (pharmacy owner / hospital owner user, or the branch manager of that branch) sees only their own subject's documents and their review status.
* SUPER_ADMIN only can open a file (short-lived signed URL) and review. Every open and every review action is audit-logged (no file contents).
* SYSTEM_ADMIN, patients, doctors, pharmacists and all other roles have no access.

## Open legal questions

* Is E-Vuze registered with NCSA as a data controller, who is the data protection officer (Law 058/2021)?
* May these documents be stored outside Rwanda (R2 has no Africa region)? Until answered, R2 is a temporary home.
* Exact retention period and consent wording.
* Exact names of the sector licences (to confirm with the regulator or first real applicants).

## API: applicant (pharmacy owner, hospital owner, branch manager)

All routes need a login and one of the roles PHARMACY, HOSPITAL_ADMIN, BRANCH_MANAGER. Responses carry `Cache-Control: private, no-store`. Anything that is not the caller's own subject answers 404.

* `GET /verification/me`: array of checklists, one per subject the caller owns or manages (normally one).
* `GET /verification/{subjectType}/{subjectId}`: the same for one subject. `subjectType` is PHARMACY, HOSPITAL or BRANCH.
* `POST /verification/{subjectType}/{subjectId}/documents` (multipart/form-data): `file` (PDF, JPEG, PNG or WebP, max 5 MB), `docType`, optional `issuer`, `referenceNumber`, `expiresAt` (ISO date, in the future). Uploading a slot again replaces a PENDING_REVIEW, REJECTED or expired document. 201 returns the document; 400 wrong or missing file; 409 the slot is already ACCEPTED; 413 too large; 503 `document storage is not configured`.
* `DELETE /verification/{subjectType}/{subjectId}/documents/{docId}`: only PENDING_REVIEW or REJECTED (409 otherwise).

Checklist shape:

```json
{
  "subjectType": "PHARMACY", "subjectId": "...", "subjectName": "...",
  "operatingStatus": "PENDING", "verificationStatus": "UNVERIFIED", "verificationReason": null,
  "inheritsFromPharmacy": false, "storageConfigured": true, "maxFileBytes": 5242880,
  "allowedContentTypes": ["application/pdf", "image/jpeg", "image/png", "image/webp"],
  "slots": [{ "docType": "SECTOR_LICENCE", "label": "...", "required": true,
              "document": { "id": "...", "docType": "...", "status": "PENDING_REVIEW", "contentType": "application/pdf",
                            "sizeBytes": 1234, "issuer": null, "referenceNumber": null, "expiresAt": null,
                            "rejectionReason": null, "reviewedAt": null, "createdAt": "..." } }],
  "otherDocuments": []
}
```

`document` is null for an empty slot. The applicant never receives a file URL or the storage key. Uploads and removals are audit-logged (`VERIFICATION_DOCUMENT_UPLOADED`, `VERIFICATION_DOCUMENT_REMOVED`).

## API: SUPER_ADMIN review (only SUPER_ADMIN; SYSTEM_ADMIN and all other roles get 403)

* `GET /super-admin/verification/documents?status=&subjectType=&limit=&cursor=`: the review queue, oldest first. `status` is PENDING_REVIEW (default), ACCEPTED, REJECTED, EXPIRED or ALL. Body is a plain array; `X-Total-Count` and `X-Next-Cursor` headers (same convention as `/orders/pharmacy-orders`; `limit` default 100, max 200). Item: `{ id, subjectType, subjectId, subjectName, docType, status, contentType, sizeBytes, issuer, referenceNumber, expiresAt, rejectionReason, uploadedByUserId, reviewedByUserId, reviewedAt, createdAt }`.
* `GET /super-admin/verification/subjects/{subjectType}/{subjectId}`: the checklist (as the applicant sees it) plus a `documents` array in the item shape above.
* `POST /super-admin/verification/documents/{docId}/open`: `{ url, expiresAt, contentType }`. The URL lives 5 minutes (`DOCUMENT_URL_TTL_SECONDS`). Audited as `VERIFICATION_DOCUMENT_OPENED`. Never cache, log or store the URL.
* `POST /super-admin/verification/documents/{docId}/accept` body `{ expiresAt?, issuer?, referenceNumber? }`; `POST .../reject` body `{ reason }` (required, max 500, shown to the applicant). Both return the item and audit `VERIFICATION_DOCUMENT_ACCEPTED` / `_REJECTED`.
* `POST /super-admin/verification/subjects/{subjectType}/{subjectId}/approve` body `{ note? }` and `.../reject` body `{ reason }`: set the operating status (PHARMACY and BRANCH reuse the existing approve/reject logic and emails; HOSPITAL is new because no hospital approval route existed). Audited as `VERIFICATION_SUBJECT_APPROVED` / `_REJECTED`.
* The existing `PATCH|PUT /super-admin/pharmacies/:id/approve` and `PATCH /super-admin/branches/:id/approve` apply the same `ENFORCE_VERIFICATION_DOCS` gate.

Applicants get a generic in-app notification (type `VERIFICATION_UPDATE`) when a document is reviewed or the account becomes VERIFIED. The text never names documents or reasons.

## Expiry

A job runs daily at 02:30 server time (`VerificationExpiryCron`): ACCEPTED documents whose `expiresAt` has passed become EXPIRED, the subject status is recomputed (VERIFIED becomes EXPIRED) and the applicant is notified. It is idempotent. Reads also treat an ACCEPTED document past its expiry as EXPIRED, so nothing waits for the job. An expired subject keeps operating until a super admin acts (the operating `status` is not changed automatically).

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `R2_ACCOUNT_ID` or `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | none | S3/R2 credentials (shared with scan storage) |
| `DOCUMENT_R2_BUCKET` | falls back to `R2_BUCKET` | private bucket for documents |
| `VERIFICATION_MAX_FILE_BYTES` | 5242880 | max file size |
| `DOCUMENT_URL_TTL_SECONDS` | 300 | signed URL lifetime (30 to 900) |
| `ENFORCE_VERIFICATION_DOCS` | false | `true` makes new approvals require VERIFIED |


## Sign-up contract (for the web and mobile clients)

Sign-up no longer needs any document. `POST /auth/register/pharmacy`, `POST /auth/register/hospital` and `PUT /auth/branch/upload-license` accept an account with no document at all; documents are uploaded afterwards through the verification endpoints above (reachable for PENDING, INVITED and REJECTED applicants). Sign-up itself is unchanged: still open to anyone, same validation, same rate limits, same email verification.

**What to send now**

* Pharmacy: the same fields as before, minus the three documents. Hospital: unchanged (documents were already optional). Branch manager: `PUT /auth/branch/upload-license` with `{}` or no value is accepted and moves an `INVITED` branch to `PENDING` (so the super admin sees it); a branch that is already `PENDING`, `APPROVED` or `REJECTED` is left unchanged. A legacy value behaves as before.
* After sign-up, log in (once the email is verified) and upload each slot with `POST /verification/{subjectType}/{subjectId}/documents` (multipart, `file` + `docType`).

**What the response now contains** (additive; existing fields are unchanged):

```json
{ "message": "...", "userId": "...", "pharmacyId": "...", "status": "PENDING",
  "verification": {
    "required": ["RDB_FULL_REGISTRATION", "SECTOR_LICENCE", "OWNER_ID_OR_PASSPORT"],
    "optional": ["NCSA_DATA_PROTECTION_CERT", "RDB_CERTIFICATE"],
    "uploadPath": "/verification/PHARMACY/<pharmacyId>/documents",
    "checklistPath": "/verification/me" } }
```

The hospital response has `hospitalId` and `/verification/HOSPITAL/<id>/documents`; the branch licence response has `verification.required = ["SECTOR_LICENCE"]` and `/verification/BRANCH/<branchId>/documents`. The lists come from `verification.config.ts`, so clients should render them rather than hard-code slots. `owner ID/passport` has no sign-up field; it is only the `OWNER_ID_OR_PASSPORT` slot.

**Deprecated base64 fields** (`rdbCertificate`, `pharmacyLicense`, `businessRegistration` on pharmacy; `rdbCertificate`, `hospitalLicense`, `businessRegistration` on hospital; `pharmacyLicense` on the branch licence route) are now OPTIONAL and marked `deprecated` in OpenAPI. If one is still sent:

| Storage configured? | Value | Result |
| --- | --- | --- |
| yes | a `data:...;base64,` URL, or raw base64, that is a PDF/JPEG/PNG/WebP up to 5 MB | stored as a document in the mapped slot (status PENDING_REVIEW, type from the bytes, audit `VERIFICATION_DOCUMENT_UPLOADED`), legacy column left empty |
| yes | a `data:` base64 URL that is not a supported type or not valid base64 | 400, nothing created |
| yes | a file over the limit | 413, nothing created |
| yes | plain text (e.g. a licence number) | kept in the legacy column as before |
| yes | the store itself fails (R2 down) | sign-up still succeeds; the value is written to the legacy column as before |
| no | anything | today's behaviour: written to the legacy column, no validation |

Slot mapping: `rdbCertificate` -> `RDB_CERTIFICATE` (optional slot; it does not satisfy the required `RDB_FULL_REGISTRATION` on its own), `businessRegistration` -> `RDB_FULL_REGISTRATION`, `pharmacyLicense` / `hospitalLicense` / branch licence -> `SECTOR_LICENCE`. A sign-up with a file in a slot does not auto-accept it: the super admin still reviews by hand.

**Removal plan:** once the web forms upload through the verification endpoints, remove the base64 fields from the three DTOs, the `/api/auth/register/...` and `/api/auth/branch/upload-license` entries in `src/common/body-limits.ts` (large 15 MB body limit), and `SignupDocumentsService`'s legacy parsing. Until then nothing is removed.

**Super admin queue:** `GET /super-admin/pharmacies/pending` and `GET /super-admin/branches/pending` now carry `documentCompleteness` per row: `{ requiredTotal, requiredAccepted, missing[], pendingReview[], rejectedOrExpired[], complete }`. `GET /super-admin/verification/subjects/{type}/{id}` carries the same under `completeness`. Approval is unchanged unless `ENFORCE_VERIFICATION_DOCS=true` (default off, not switched on by this change).
