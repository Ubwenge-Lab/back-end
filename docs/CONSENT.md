# Patient consent before a hospital registers an existing patient

Status: back-end implemented. Web (receptionist flow) and mobile (code display) still to build.

## Why
Searching finds a patient who already exists on the platform but has no link to the caller's hospital: staff see only a masked match (first name, last initial, masked phone, id). Before the hospital can register (link) that patient, the **patient** must give a one-time code. Brand-new patients (`POST /hospitals/:id/patients`) are not affected.

A patient who already has a link to the hospital (own appointment, admission, prescription, invoice) does not need consent; the consent endpoints answer `409 CONSENT_NOT_NEEDED` for them.

## Flow
1. Search: `POST /hospitals/:id/patients/search` returns `registered: false` and the patient `id`.
2. Request: `POST /hospitals/:id/patients/:patientId/consent/request` (roles HOSPITAL_ADMIN, RECEPTIONIST of that hospital). No body.
   The back-end creates a challenge and delivers a 6-digit code to the **patient** only (socket event, in-app notification without the code, email when email is configured). The response never contains the code and says nothing about whether delivery worked.
3. The patient reads the code to the receptionist.
4. Verify: `POST /hospitals/:id/patients/consent/verify` body `{ "challengeId": "<uuid>", "code": "123456" }`. Success returns a one-time `consentToken`, valid 24 h.
5. Register: `POST /hospitals/:id/patients/register` body `{ "patientId": "<uuid>", "consentToken": "<token>" }`. The token is spent in the same transaction as the registration (a failed registration does not burn it). Without a valid token: `403 CONSENT_REQUIRED`.

Only the staff user who requested the challenge, at the same hospital, can verify and spend it.

## Responses

Request `200`:
```json
{ "challengeId": "uuid", "expiresAt": "ISO", "resendAvailableAt": "ISO", "maxAttempts": 5,
  "message": "If the patient can be reached, a one-time code has been sent to them. Ask the patient to read it to you." }
```
Calling request again while a challenge is open **resends** (a new code replaces the old one) once the cooldown passed.

Verify `200`: `{ "consentToken": "...", "patientId": "uuid", "grantExpiresAt": "ISO" }`. Show the token only to the app (do not display or log it); keep it in memory until the registration call.

Register `201`: the registration row (unchanged).

## Error bodies
Errors keep the usual shape `{ statusCode, message, timestamp, path, correlationId }` and add a stable `code` (plus `retryAfterSeconds` / `attemptsRemaining` where relevant). Branch on `code`, not on `message`.

| HTTP | code | Meaning / UI |
|---|---|---|
| 400 | `CONSENT_CODE_INVALID` | Wrong code; `attemptsRemaining` tells how many tries are left |
| 403 | `CONSENT_LOCKED` | 5 wrong codes: start a new request |
| 410 | `CONSENT_EXPIRED` | Code older than 10 minutes: ask for a new code |
| 409 | `CONSENT_ALREADY_USED` | Code already verified (or replaced by a resend) |
| 404 | `CONSENT_NOT_FOUND` | Unknown challenge, or not yours |
| 404 | `CONSENT_PATIENT_NOT_FOUND` | No such patient |
| 409 | `CONSENT_NOT_NEEDED` | Patient already linked to this hospital: register directly |
| 429 | `CONSENT_RESEND_COOLDOWN` | Wait `retryAfterSeconds` (also `Retry-After` header) |
| 429 | `CONSENT_SEND_LIMIT` | Code already sent 3 times: wait until it expires |
| 429 | `CONSENT_RATE_LIMITED` | Too many requests for this patient / hospital / staff user in the last hour |
| 403 | `CONSENT_REQUIRED` | Register called without a valid, unspent, unexpired token for this patient, hospital and user |
| 400 | (validation) | `code` must be 6 digits, `challengeId` and `patientId` UUIDs |

## Limits
Code 6 digits (CSPRNG), valid 10 min, max 5 attempts per challenge (counted across resends), resend cooldown 60 s, max 3 sends per challenge, new challenges per hour: 5 per patient, 3 per patient+hospital, 20 per staff user. Grant valid 24 h, single use.

## What the patient app must do (mobile/web follow-up)
- Socket (same connection as notifications): listen for the `patientConsentCode` event `{ challengeId, code, hospitalName, expiresAt }` and show the code with the hospital name. The event is **not stored**; the persisted notification (type `PATIENT_CONSENT_REQUEST`) says a request was made but contains no code. It carries the hospital as a structured field, `data: { hospitalName }` (additive; the English `message` text is unchanged), on both the `GET /notifications` items and the `newNotification` socket event, so clients should read `data.hospitalName` instead of parsing the message. Older notifications have `data: null`. A patient who is offline and has no email delivery will not receive the code: the receptionist can resend after the cooldown once the patient has the app open.
- `GET /patient-portal/linked-hospitals` (PATIENT) lists hospitals that registered them: `[{ hospitalId, name, address, registeredAt }]`. Revoking a link is not implemented (follow-up, needs a policy on medical-record retention).

## Storage and logging
Only keyed hashes are stored (`HMAC-SHA256`, key `CONSENT_HMAC_KEY`, falling back to `JWT_SECRET`). The code is never logged, never put in an audit row and never returned to staff. Audit actions: `PATIENT_CONSENT_REQUESTED`, `PATIENT_CONSENT_GRANTED` (verification, and again when the grant is spent), `PATIENT_CONSENT_FAILED` (wrong code, lock, cooldown, rate limit; outcome FAILURE) with ids and a reason only.
