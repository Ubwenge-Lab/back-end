# Uploads: storage references (contract for web and mobile)

Files no longer have to travel through Postgres as base64. When document storage (R2) is configured, `POST /upload/*` writes the bytes to private object storage and returns a **reference**. The reference goes wherever a data URI used to go; the database keeps only the object key. Nothing changes for a client that ignores the new fields.

## What to send
`multipart/form-data`, field `file` (unchanged). Caps and types per route are unchanged (prescription/licence 10 MB, diagnostic result 20 MB, medication image 5 MB; PDF/JPEG/PNG/WebP, DICOM on the diagnostic route). The content is checked by its magic numbers; a fake PDF gets 400 and nothing is stored.

| Route | Stored as | Key |
|---|---|---|
| `POST /upload/prescription` | object | `prescription/yyyy/mm/<uuid>.<ext>` |
| `POST /upload/license` | object | `license/yyyy/mm/<uuid>.<ext>` |
| `POST /upload/diagnostic-result` | object | `diagnostic-result/yyyy/mm/<uuid>.<ext>` |
| `POST /upload/medication-image` | **always inline data URI** (small image shown in lists; not a migrated column) | n/a |
| lab results (`/lab-results/.../upload`) | encrypted envelope kept as an opaque object (server side only; the request is unchanged) | `lab-result/yyyy/mm/<uuid>.bin` |

## What comes back (storage configured)
```json
{
  "url": "evzdoc:v1:<signature>:prescription/2026/12/<uuid>.pdf",
  "ref": "<same as url>",
  "storage": "object",
  "storageKey": "prescription/2026/12/<uuid>.pdf",
  "contentType": "application/pdf",
  "size": 12345,
  "previewUrl": "https://... (signed, expires in 5 minutes)",
  "previewExpiresAt": "2026-12-26T10:05:00.000Z",
  "fileName": "scan.pdf", "fileType": "application/pdf", "sizeKb": 12
}
```
Not configured (dev/CI), `?legacy=1`, or `UPLOAD_STORAGE_DISABLED=1` on the server: the old shape, `url` is a `data:` URI, `storage` is `"inline"`.

## What to do with it
1. **Attach**: send `ref` (or `url`, the same string) in the field that used to take the data URI: `fileUrl` (prescriptions, diagnostic findings), `pharmacyLicense` (`PUT /auth/branch/upload-license`, pharmacy update), `attachmentUrl` (leave request), and so on. The server stores the key only. A client that already forwards `url` unchanged needs **no change**.
2. **Show it right after upload**: use `previewUrl` (short-lived; never store or cache it). Need a new one later: `GET /upload/preview?ref=<ref>`.
3. **Discard** an upload that was never attached: `DELETE /upload/file` with `{ "fileUrl": "<ref>" }`. A reference already attached to a record is refused (400); change or clear the record instead.
4. **Display saved documents**: unchanged for now. Reads prefer the object and rebuild the same data URI the column used to hold, falling back to the legacy column. Lists may therefore still carry data URIs for documents; a follow-up adds signed URLs next to those fields.

Do not render `url` as an image source when storage is configured: it is a reference, not bytes. Use `previewUrl`.

## Security
- References are signed and bound to the uploading user: another user (or a forged or edited reference) gets 400 when attaching, previewing or deleting. Objects are never public; every read is a short-lived signed URL or goes through the existing authorised endpoints.
- Access rules of the records (who may read a prescription, licence, lab result) are unchanged.
- Storage down while configured: the upload answers 503 (retry). It never silently falls back to the database. (Lab results fall back to the column so a technician is never blocked.)
- Request body limits are unchanged; references are tiny, so a client that switches no longer needs the large JSON limit on those routes.

## Migration path
1. Back end (this change) deployed; storage configured: new uploads are objects, old clients keep working.
2. Web/mobile: show `previewUrl` after upload, send `ref`; stop depending on base64 in responses.
3. Owner runs `scripts/migrate-legacy-documents.ts` for existing rows (docs/LEGACY-DOCUMENTS.md).

## Separate R2 credentials for documents

Documents can use their own bucket and token, independent of the scans bucket. Set `DOCUMENT_R2_BUCKET` and, if the documents token differs from the scans token, `DOCUMENT_R2_ACCESS_KEY_ID`, `DOCUMENT_R2_SECRET_ACCESS_KEY` and (when the account differs or you prefer an explicit endpoint) `DOCUMENT_R2_ENDPOINT` or `DOCUMENT_R2_ACCOUNT_ID`. Each of these falls back to its shared `R2_*` counterpart, so a single shared token keeps working. The endpoint must be the account origin (`https://<account-id>.r2.cloudflarestorage.com`); a trailing bucket path is removed automatically. The legacy-documents migration script reads the same names.
