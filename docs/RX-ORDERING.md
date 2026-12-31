# Prescription-only ordering

How a prescription-only (Rx) medicine gets from a patient's phone to a pharmacy order, what exists, and what the mobile app needs. Typed line items are the source of truth; there is no OCR/VLM step for scan requests.

## 1. The flow today (mapped 21 Dec 2026)

| Step | Who | Route | Result |
| --- | --- | --- | --- |
| a. Photo/PDF stored | patient | `POST /scans` (multipart, R2) | `PrescriptionScan` row, no prescription yet |
| b. Prescription row created | patient | **new:** `POST /prescription-requests` `{scanId, branchId, notes?}` | `Prescription` `PENDING`, `branchId` = chosen branch, scan linked |
|  | patient (web checkout, older) | `POST /prescriptions` `{fileUrl, fileName, fileType}` (base64 from `POST /upload/prescription`) | `PENDING`, no branch; branch queue only sees it if AI matching tags stock |
|  | doctor | `POST /prescriptions/hospital-issue` | digital prescription with typed items |
|  | counter staff | `POST /prescriptions/staff-direct-upload` | `PENDING`, `branchId` = staff branch |
| c. Review in the queue | pharmacist, cashier, branch manager, nurse | `GET /prescriptions/branch?status=PENDING` (rows with `branchId` = my branch, or AI-matched stock at my branch); scan viewed with `GET /scans/prescription/:id` + `GET /scans/:id/url` | |
| d. Approve (the web portal's path) | same staff | `POST /prescriptions/:id/confirm-transcription` `{items[], createOrder?, type?, paymentMethod?}` | replaces the typed items, sets `APPROVED`, `reviewedAt`; with `createOrder: true` also places the order for the patient at that branch. 403 unless the prescription is in the caller's branch queue |
| e. Reject | same staff (+ `PHARMACY` owner) | `PUT /prescriptions/:id/status` `{status:'REJECTED', rejectionReason}` | `REJECTED`, patient notified. **The web portal has no button for this** (see section 4) |
| f. Order | patient | `POST /orders` with `prescriptionId` (`Idempotency-Key` supported) | order `PENDING` at the branch |

Order validation (`OrdersService.create`) for a `prescriptionId`:

1. prescription exists (404), belongs to the caller (403), is `APPROVED` (400);
2. **(added)** no order exists for it yet (409); the unique index `orders.prescriptionId` also decides concurrent attempts (409);
3. **(added)** when the prescription carries a `branchId` (patient request, counter upload): the order's `branchId` must equal it and belong to `pharmacyId` (400), and every prescription-only item must be a typed line with a matched medication and within the prescribed quantity (400);
4. existing: pharmacy approved, each item belongs to the pharmacy, stock, and a prescription-only item without any `prescriptionId` is refused.

Tenancy: patients only see and use their own prescriptions; staff see a prescription only through a real link (its branch, a matched stock line, an order, its hospital) via `canReadPrescription`, now also enforced on `PUT /prescriptions/:id/status` (it was open to any pharmacist/cashier/nurse/pharmacy owner before).

Statuses: `PENDING` -> `APPROVED` | `REJECTED`. A rejected request stays rejected; the patient uploads a new scan and sends a new request.

## 2. What was missing and was added

- `POST /prescription-requests`: attach a scan of mine to a request for a branch. Idempotent per scan (see contract).
- `GET /prescription-requests`: my prescriptions with status, rejection reason, branch, typed items, order link and a `canOrder` flag; no base64, no user data.
- `POST /orders` rules 2 and 3 above, and the 409 for a prescription that already has an order.
- `PUT /prescriptions/:id/status`: tenancy check; a rejection needs a reason.

No new approval workflow: the pharmacist approves through the existing `confirm-transcription` (web: Branch -> Prescriptions).

## 3. Contract for the mobile team

All routes need a patient JWT. Base path `/api`.

### Send a scan to a branch

`POST /prescription-requests`  body `{ "scanId": uuid, "branchId": uuid, "notes"?: string (<= 500) }` -> **201** a request object (below).

- `scanId` must be one of the caller's own undeleted scans; anything else is **404** (no hint whether it exists).
- `branchId` must be an approved, active branch of an approved pharmacy (public list: `GET /pharmacies/locations/public`), else **404**.
- Idempotent: repeating the call for the same scan and the same branch (retry, double tap, concurrent calls) returns the same request, never a second one. No `Idempotency-Key` header is needed: the scan is the idempotency anchor. A scan already attached to another branch's request, to another prescription, or to a rejected request answers **409**: upload a new scan (`POST /scans`) to send another request.

### List my prescriptions

`GET /prescription-requests?status=PENDING|APPROVED|REJECTED` (optional; latest 100, newest first) -> **200** array of:

```
{ id, status: PENDING|APPROVED|REJECTED, rejectionReason: string|null, reviewedAt: iso|null, createdAt: iso,
  branch: { id, name, address, pharmacyId, pharmacyName } | null,
  scanIds: [uuid],
  items: [{ id, medicationName, dosage, frequency, duration, quantity, matchedMedicationId: uuid|null, available }],
  order: { id, orderNumber, status } | null,
  canOrder: boolean }          // APPROVED and no order yet
```

`items` stay empty until the pharmacist has typed them. Show `rejectionReason` for `REJECTED`. `GET /prescriptions/my-prescriptions` still exists but returns whole rows including any base64 image; prefer the route above.

### Doctor-issued prescriptions in the list (additive)

`POST /prescriptions/hospital-issue` creates an `APPROVED` prescription (`branch: null`, id `EVUZE-PRESC-<year>-<6 digits>`, **not a UUID**). It is in the same list. Every item of `GET /prescription-requests` (and the new `GET /prescription-requests/:id`) also carries:

```
source: "SCAN" | "DOCTOR",
doctor: { id, name } | null, hospital: { id, name } | null,
diagnosis: string | null,                       // the patient's own record; these routes are patient-only and owner-scoped
refillsAllowed: int | null, refillsRemaining: int | null,   // DOCTOR rows only
expiresAt: iso | null, expired: boolean,       // DOCTOR: issue date + 7 days; SCAN: null, false (see "Expiry")
items[]: + instructions: string | null,         // derived "<dosage>, <frequency>, for <duration>" (no column exists)
          + dispenseStatus: PENDING|HOSPITAL_DISPENSED|DISPATCHED_TO_PHARMACY|FULFILLED,
          + isHospitalMed: boolean, pharmacyId: uuid | null
```

`GET /prescription-requests/:id`: owner only. Someone else's id, an unknown id and a malformed id are all **404** (never 403). The id is only charset/length checked (`[A-Za-z0-9-]{1,64}`), because doctor ids are not UUIDs and seeded UUIDs have version 0.

### `canOrder`, `suggestedPharmacy`, per-line `orderable`

`canOrder` is true only when the prescription is `APPROVED`, has no order, and **at least one line is orderable**. A line is orderable when: not hospital-dispensed (`isHospitalMed` false, `dispenseStatus` `PENDING`); it has a `matchedMedicationId`; that stock sits in an active, `APPROVED` branch of an `APPROVED` pharmacy (and the line's `pharmacyId`, if set, matches); and the stock quantity covers the line quantity. For a request sent to a branch, the stock must also be at that branch. A prescription whose lines are all hospital-dispensed has `canOrder: false`.

`suggestedPharmacy: { pharmacyId, branchId, name } | null` is set only for a branchless (doctor) prescription with `canOrder` true; `name` is the pharmacy name. Rule: group the orderable lines by (pharmacyId, branchId) of their matched stock; take the group with the most lines; ties break on `pharmacyId` then `branchId` ascending (string order). Deterministic. Items flagged `orderable: true` are exactly the lines you can order from that branch (or from the request's own branch); order them with `branchId` / `pharmacyId` from `suggestedPharmacy` and `items[].matchedMedicationId`, quantity <= `items[].quantity`. Lines with `orderable: false` (hospital-dispensed or out of stock) are not ordered.

`POST /orders` with a doctor-issued prescription (no branch) accepts any approved branch, but now holds prescription-only items to the typed lines: not on the prescription, only covered by a hospital-dispensed line, or above the prescribed quantity -> **400**. Web-checkout uploads (no branch, no doctor) keep the older looser rules.

### Expiry (owner decision, 24 Dec 2026)

- A doctor/hospital-issued prescription (`source: "DOCTOR"`) is valid for **7 days from issue**. The window is one constant, `PRESCRIPTION_VALIDITY_DAYS` (`src/prescriptions/prescription-validity.ts`, default 7, env override with a whole number 1..365; anything else falls back to 7). Documented in `.env.example`.
- `expiresAt = createdAt + validity` (the row's `createdAt` is the issue time). Derived on read, no column and no backfill: rows issued before this change get it too.
- After `expiresAt`: `status` stays `APPROVED`, `expired: true`, `canOrder: false`, every line `orderable: false`, `suggestedPharmacy: null`. `expired` is only true for an approved doctor prescription **without an order**; once an order exists it is `false` (the prescription was used, there is nothing to warn about).
- `POST /orders` with an expired prescription: **400** `This prescription has expired. Ask your doctor for a new one.` An already-used prescription still answers 409 first.
- `SCAN` requests (patient photo/PDF) keep `expiresAt: null`, `expired: false` (no expiry rule). Pharmacy medications carry their own expiry handling, unchanged.
- The pharmacist QR check (`verify`) used a hard-coded 30 days; it now uses the same constant.
- **Refills.** Ordering does not consume refills in this code (one order per prescription; `refillsRemaining` is only decremented by the pharmacist QR verification), and no refill window is modelled. Chosen rule: every order, refill or not, must fall inside 7 days of the original issue date. A patient with `refillsRemaining > 0` after expiry needs a new prescription. No expiry notification is sent (no reminder, kept out as not trivial).

### Per-line `instructions`

`prescription_medications.instructions` (nullable text, migration `20261224100000_prescription_medication_instructions`). `POST /prescriptions/hospital-issue` accepts an optional `instructions` per medication line: trimmed, control characters stripped (newlines kept), max 500 characters, plain text (HTML tags are rejected with 400; `<` and `>` as comparison signs are fine); blank means absent. The API returns the stored text when present, otherwise the derived "dosage, frequency, for duration" text (or `null`). Clients must escape on output. Scan requests (`confirm-transcription`) do not take this field.

### Location-aware `suggestedPharmacy`

`GET /prescription-requests` and `GET /prescription-requests/:id` accept optional `lat` and `lng` (decimal degrees; lat -90..90, lng -180..180; both or neither, else 400; the error never echoes the values). Rule: among the branches covering the MOST orderable lines, pick the **nearest** (haversine to `branches.latitude/longitude`; branches without coordinates rank after those with); remaining ties fall back to `pharmacyId` then `branchId`. Without `lat`/`lng` the old deterministic rule is unchanged. `suggestedPharmacy` then also carries `distanceKm` (number, 1 decimal; `null` if that branch has no coordinates); the key is absent when no position was sent. Both routes answer `Cache-Control: private, no-store`.

**Privacy (locked rule): the position is never saved server-side.** It is used in memory for that one response only: no DB write, no cache, no logger line (the request logger only prints the route template, never the query string), and `lat`/`lng` are scrubbed from Sentry events (`request.url`, `query_string`) and from OpenTelemetry HTTP span attributes (`http.target`, `http.url`, `url.query`, `url.full`). Tests cover each. Caveat outside the app: Render's own router/access logs may record request URLs including the query string; if that is not acceptable, move the position into a header or POST body.

### Notification when a doctor issues a prescription

`POST /prescriptions/hospital-issue` now notifies the patient (after the prescription is committed): `type: "PRESCRIPTION_READY"`, title "New prescription", message "Your doctor sent you a prescription." No medicine names, diagnosis, doctor or hospital in the text (privacy). Notification rows (and the socket push) carry a new nullable top-level `prescriptionId` (the prescription's id, e.g. `EVUZE-PRESC-2026-123456`) to deep-link to `GET /prescription-requests/:id`; it is null for every other type. Migration `20261223140000_notification_prescription_ready` (enum value + one nullable column, no FK). A notification failure never fails the prescription.

### Order with an approved prescription

`POST /orders` (header `Idempotency-Key: <uuid>`) with `prescriptionId`, `branchId` = `branch.id`, `pharmacyId` = `branch.pharmacyId`, items from `items[].matchedMedicationId` (quantity <= `items[].quantity`; skip lines with a null `matchedMedicationId`, the pharmacist sells those at the counter).

Errors: 400 not approved / other branch / item not on the prescription / quantity above prescribed; 403 not yours; 404 unknown; **409** `This prescription has already been used for an order` (one order per prescription).

### Viewing the scan

`GET /scans/:id/url` (owner) as before.

## 3a. New notification type `PRESCRIPTION_REQUEST_RECEIVED`

`POST /prescription-requests` now notifies the branch's active pharmacists and its manager with `type: "PRESCRIPTION_REQUEST_RECEIVED"` (title "New prescription request"). Any web or mobile notification screen that switches on `type` (icon, colour, deep link) can now receive a value it has never seen. Clients need a default branch:

- render title and message with a generic icon (no crash on an unknown enum value, no blank row);
- for pharmacy users, deep-link to the branch prescription queue (`/prescriptions/branch?status=PENDING`) when the type is recognised, otherwise just open the notification list;
- do not filter unknown types out of the unread badge count.

The clients are not edited by this change.

### `GET /prescriptions/branch` response additions (web review page)

Each row now also carries:

- `branch`: `{ id, name }` of the prescription's `branchId`, or `null` when it has none (AI-matched older uploads).
- `scans`: the live (not deleted) scans linked to the prescription, newest first, as `{ id, createdAt }` only. A scan has no status of its own: its presence is the "has a scan" signal, and the prescription's `status` stays the review status. No object keys, hashes or URLs are returned; fetch the image through `GET /scans/prescription/:id` and `GET /scans/:id/url` as before.

## 4. Gaps and dangers (report, not built)

- **The web portal cannot reject.** `branch/prescriptions` only has "approve" (`confirm-transcription`); `PUT /prescriptions/:id/status` with a reason exists but no screen calls it. Until it does, a patient request the pharmacist cannot honour stays `PENDING` forever. Needs a small web change (reject + reason).
- **One order per prescription; cancelled orders now free it.** `orders.prescriptionId` stays unique (a live order still answers 409). Additive fix (migration `20261221120000_orders_released_prescription_id`, one nullable column, no FK): when an order is cancelled from PENDING, ACCEPTED or PREPARING (patient `PATCH /orders/:id/cancel` or pharmacy status update), the same transaction nulls `prescriptionId` and keeps the id in `releasedPrescriptionId` for audit, so the patient can order again from the same approved prescription. Cancels from READY_FOR_PICKUP / OUT_FOR_DELIVERY keep the link (the medicine may have left the pharmacy): those still burn the prescription. Side effect: a released prescription no longer shows the cancelled order in `GET /prescription-requests` (`order: null`, `canOrder: true`).
- ~~No pharmacist notification for a new request.~~ Fixed: when `POST /prescription-requests` creates a NEW request, the branch's ACTIVE pharmacists and its manager get a `PRESCRIPTION_REQUEST_RECEIVED` notification ("New prescription request", no patient data; migration `20261221130000_notification_type_prescription_request` adds the enum value). Replays and lost races do not notify; a notification failure never fails the request. Cashiers and nurses are not notified (they can still see the queue).
- Prescriptions without a `branchId` (web checkout, hospital-issued) keep the older, looser rules: an approved one can still be used for any prescription-only item at one pharmacy.
- ~~`POST /orders` did not check that `branchId` belongs to `pharmacyId`.~~ Fixed: every order now needs a branch of the named pharmacy (404 unknown branch, 400 mismatch).
- ~~`confirm-transcription` could re-approve a prescription after an order existed.~~ Fixed: 409 `This prescription already has an order; its items can no longer be changed` (check and item replacement in one transaction). PENDING prescriptions and re-edits before an order still work.
- Request rows have `aiProcessingStatus = null`; the web branch page prints "AI: null" for them (cosmetic).
