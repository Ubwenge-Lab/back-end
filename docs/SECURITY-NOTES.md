# Security notes: decisions and known residual risks

Last reviewed: 14 Dec 2026. Each entry says what the behaviour is, why it was accepted or left alone, and what to do about it.

## 1. Logout does not revoke the access token (accepted risk, 15 minutes)

**Behaviour.** `POST /auth/logout` clears the stored refresh token (`user.refreshToken = null`). The access token already issued stays valid until it expires (`JWT_EXPIRATION`, 15m in staging and CI). Within that window a copied access token still works.

**Decision.** Accepted. We checked the options and none is both safe and small:

- Bumping `tokenVersion` on logout would revoke the access token, but it also signs the user out of every other device (the version check covers all of the user's tokens). Rejected: logging out on a phone must not log out the web session.
- A per-token denylist (jti) would revoke exactly one token, but needs a shared store checked on every request. Explicitly out of scope: no global denylist.
- Shortening `JWT_EXPIRATION` shrinks the window but increases refresh traffic; it is a config choice, not a code change, and can be made later if the risk is judged too high.

What does revoke everything today: password change, password reset and staff deactivation bump `tokenVersion`, clear the refresh token and (for password change) drop the user's notification sockets. The branch manager temp-to-permanent password change now does the same.

Note on refresh tokens: only one refresh token hash is stored per user, so signing in on a second device replaces the first device's refresh token. A user is therefore already effectively limited to one refreshable session; the 15 minute access token is the only thing that outlives logout.

**Recommendation if the window must close.** Add a short-lived per-session id to the token and check it, or lower `JWT_EXPIRATION`. Revisit if sessions ever need to be killed individually (for example a "sign out this device" screen).

## 2. CORS allows any `*.vercel.app` origin with credentials (not changed)

**Behaviour.** `src/main.ts` enables CORS with `credentials: true` and the origin allow-list includes the regex `/^https:\/\/.*\.vercel\.app$/`, in addition to `FRONTEND_URL` and `http://localhost:3000`.

**Risk.** Anyone can deploy a site on `*.vercel.app`. A page on such a domain is an allowed origin, so a browser will let it make credentialed cross-origin calls to the API and read the responses. Authentication here is a bearer token in the `Authorization` header (not a cookie), which limits the damage: a hostile page cannot ride a victim's session unless it also obtains the token (for example via XSS or a phishing page that asks for a login). It does let a hostile site call the API from a victim's browser with a token the victim typed into it, and it widens the surface for any future cookie-based auth.

**Recommended fix.** Remove the wildcard regex and list the exact frontend origins in `FRONTEND_URL` (comma separated), including the specific Vercel production and preview URLs that are really used. If previews must be allowed, restrict the regex to the project's own pattern (for example `^https://e-vuze-[a-z0-9-]+-<team>\.vercel\.app$`) instead of any subdomain.

**Why it was not changed.** The set of origins used by production and preview deployments cannot be verified from this repository, and removing the regex could break the live frontend. Change it together with someone who can confirm the deployed origins, and test on staging first.

## 3. Other known residual risks

- **Super admin bootstrap password.** `AuthService.login` compares the super admin password with `SUPER_ADMIN_PASSWORD` (no built-in default any more) only to set `requiresPasswordChange`. The seed and restore scripts refuse to run when `NODE_ENV`/`APP_ENV` is production or `DATABASE_URL` points at a remote host unless `ALLOW_SEED_IN_PRODUCTION=true`, and the super admin / system admin accounts are only seeded when `SUPER_ADMIN_PASSWORD` / `SYSTEM_ADMIN_PASSWORD` are provided.
- **Swagger UI at `/api/docs`.** It is registered unconditionally in `src/main.ts`, so it is also served in production. It exposes the API surface, not data. Consider disabling it in production or putting it behind auth.
- **Payment status writers.** Several code paths mark a hospital invoice PAID (cashier mark-paid, the secured hospital payment webhook). Only the mock checkout callback and claim reconciliation understand the insurer/patient split. Real payment providers, when added, must reuse `isPatientShareSettled` (`src/common/utils/hospital-settlement.util.ts`).
- **OTP and contact-change codes in logs.** `OTP_DEV_LOG=true` writes one-time codes to the logs. Boot validation rejects it in staging and production, and the OTP service and profile service each refuse to log it outside development and test on their own.

## 4. Rate limiting (Redis-backed, fail-open)

- Default 100 requests/minute per **user id** (valid JWT) or, without one, per IP. `/auth` routes allow 5 and `/otp` routes 3 per minute per **IP + normalised email/phone** (one IP cannot lock out other accounts); a further ceiling of 15/minute per account across all IPs stops brute force by rotating IPs. Health endpoints are exempt. 429 body and `Retry-After` header are unchanged.
- Env (defaults in brackets): `THROTTLE_LIMIT` [100], `THROTTLE_TTL_MS` [60000], `THROTTLE_AUTH_LIMIT` [5], `THROTTLE_OTP_LIMIT` [3], `THROTTLE_ACCOUNT_LIMIT` [15].
- `REDIS_URL` (optional, `redis://` or `rediss://`): counters are shared by every instance (`src/common/throttling/redis-throttler.storage.ts`, atomic Lua script). Unset: in-memory per instance.
- If Redis is unreachable at boot or goes down, the app keeps serving and counts in memory, with one warning log per outage ("Redis unreachable"), and switches back when Redis returns. Redis being down never blocks traffic.
- `trust proxy` is set to 1 in `src/main.ts`, so the IP is the real client address behind Render.

## Guest medicine search (no login)

`GET /api/availability/public?q=&lat=&lng=&radius=&limit=` is the only unauthenticated *availability* route (see "Public (unauthenticated) routes" below for every other open route).

- Returns business-public facts only (name, address, phone, price, distance, `inStock`). No exact quantity, no expiry date.
- `q` 2-60 chars, radius <= 20 km, limit <= 20. The location is used to rank that single request; it is never stored or logged (the logging interceptor does not log query strings).
- Throttled per IP: `THROTTLE_PUBLIC_SEARCH_LIMIT` (default 30 per minute). Carrier-NAT users share an IP, so raise it if real traffic trips it.
- The signed-in routes (`/availability`, `/availability/delivery-quote`, `PATCH /availability/location`) are still PATIENT-only. `PATCH /availability/location` is now a no-op that answers `{ stored: false, reason }` and writes nothing (owner rule: location is never saved server-side). Remaining readers/writers of `Patient.lastLat/lastLng`: `AuthService.registerPatient` still copies optional `latitude/longitude` from the sign-up form into those columns, and `TriangulationService` (super-admin map, `view=live`) reads them; with no other writer, `live` points come only from sign-up coordinates. Decide whether to drop the sign-up write and the column.

## Public doctor slots

`GET /api/doctors/:id/slots?date=YYYY-MM-DD` needs no login (it feeds the booking picker).

- Throttled per IP: `THROTTLE_PUBLIC_SLOTS_LIMIT` (default 60 per minute).
- Returns only the doctor's free time labels for the requested day — no patient or appointment data.

## Sessions per device

Each sign-in creates a row in `auth_sessions`; both tokens carry its id (`sid`).

- Signing in on a second device no longer signs out the first (the old model kept one refresh token per user).
- `POST /auth/logout` deletes only the calling device's session, and that device's access token stops working immediately (the JWT strategy and the chat/notification sockets look the session up).
- Refresh rotates the token inside the same session. The stored fingerprint is SHA-256 of the whole token; presenting an older token for that session ends the session (replay detection).
- Changing or resetting a password still revokes every session (tokenVersion bump plus session rows deleted); the caller gets a fresh session.
- At most 10 sessions per user (least recently used dropped); expired rows are pruned on sign-in.
- Tokens issued before this change have no `sid` and keep working until they expire; their first refresh converts them to a session.
- Cost: one primary-key lookup per authenticated request.

## Cleanup of growth tables

`GrowthCleanupService` (`src/maintenance/`) runs daily at 03:30 (server time, `@nestjs/schedule`) and deletes:

- `order_idempotency_keys`, `appointment_idempotency_keys` and `scan_idempotency_keys` rows older than 24 hours (the replay windows of `POST /orders`, `POST /appointments/book` and `POST /scans`);
- `auth_sessions` rows whose `expiresAt` is in the past.

Each step is one `deleteMany` with a time predicate, so it is idempotent and safe when several API instances run it at once. It logs only the counts. A failing step is logged by error name and does not stop the other step. `run()` can also be called by hand (for example from a one-off script) to prune on demand.

## Public (unauthenticated) routes

The JWT guard is applied per controller/handler (it is not a global guard), so "public" means: `@Public()`, or no JWT guard on the class or handler. `src/common/testing/public-routes.spec.ts` fails if this set changes, so a new open route cannot slip in unreviewed. Last audited 22 Dec 2026. All of them sit behind the global throttler (default 100/min per IP); the stricter per-route limits are noted.

| Route | Returns / does | Throttle |
|---|---|---|
| `GET /` | static HTML hello | global |
| `GET /health/live`, `/health/ready` | liveness/readiness | exempt |
| `GET /availability/public` | guest medicine search: name, address, phone, price, distance, `inStock` | `THROTTLE_PUBLIC_SEARCH_LIMIT` (30) |
| `GET /pharmacies/locations/public` | approved active branches: name, address, phone, coordinates, open/closed, hours | 30 |
| `GET /pharmacies` | approved pharmacies, **allow-list**: id, name, address, phone, latitude, longitude, operatingHours, logoUrl, status, isLocationVerified, medication count | 30 |
| `GET /medications/search` | in-stock medications of approved pharmacies, **allow-list**: id, name, chemicalName, description, category, price, requiresPrescription, imageUrl, `inStock`, pharmacyId/branchId, pharmacy and branch name/address/phone/coordinates. Exact `quantity` only with a valid login | 20 |
| `GET /medications/:id` | same public projection (404 unless pharmacy APPROVED and branch active). The owning pharmacy, its branch manager/staff and super admins (valid token) also get quantity, lowStockThreshold, batchNumber, expiryDate, manufacturer, timestamps; the inventory edit pages need these | 30 |
| `GET /medications/registry/search` | national medicine registry (public regulatory data) | 20 |
| `GET /medications/suggest` | autocomplete: `{ suggestions: [{ text, kind, medicationId? }] }` (max 8). Only names of in-stock medications at APPROVED pharmacies / active branches, and registry generic names. No prices, stock, pharmacy data. `Cache-Control: public, max-age=60`. See docs/MEDICINE-SUGGEST.md | 60 |
| `GET /doctors/:id/slots` | free time labels for a day | `THROTTLE_PUBLIC_SLOTS_LIMIT` (60) |
| `GET /insurance/providers` | list of insurer names | global |
| `GET /leave/types` | static leave type list | global |
| `GET /support/tickets/settings` | support name/email/phone | 30 |
| `POST /support/tickets` | anonymous support ticket (auth optional) | 5/min per IP |
| `POST /auth/login`, `/auth/register/{patient,pharmacy,hospital}`, `/auth/hospital-staff/activate`, `/auth/verify-email`, `/auth/resend-verification`, `/auth/forgot-password`, `/auth/reset-password` | account flows | auth limits (section 4) |
| `POST /auth/otp/{request,verify,resend}` | OTP flows | OTP limits (section 4) |
| `POST /payments/webhook/{mtn,hospital,mock-callback}`, `POST /prescriptions/webhook/external-fulfillment` | provider callbacks, protected by `WebhookAuthGuard` (signature/secret), not a login | global |
| `GET /auth/crash` | Sentry test. Returns 404 unless `ENABLE_SENTRY_TEST_ROUTE=true` (it used to throw for anyone, letting anyone flood Sentry) | global |

Rules for public responses: use `select` allow-lists, never `include: true` or a whole Prisma row. Never return licence numbers/documents, manager or owner emails, temp-password hashes/expiry, owner user ids, cost or supplier data, batch/expiry, or exact stock to anonymous callers. `medications.public-response.spec.ts` deep-scans the responses for keys matching `/password|hash|token|secret|license|email/i`.

## Request body and upload limits

- JSON and form bodies are limited to `BODY_LIMIT_DEFAULT` (default 1 MB). Only routes whose body carries a base64 document get `BODY_LIMIT_LARGE` (default 15 MB): pharmacy and hospital registration, `PUT /auth/branch/upload-license`, `/pharmacies/*`, `/medications/*`, `POST /leave/request`. The list is in `src/common/body-limits.ts`; add a route there only if it really takes a document in JSON.
- Too-large and malformed bodies get the standard JSON error (413 / 400), not an HTML page.
- Multipart routes set the cap in multer (single file, size and type allow-list, bounded field count): `/upload/prescription` and `/upload/license` 10 MB (PDF, JPEG, PNG), `/upload/medication-image` 5 MB (images), `/upload/diagnostic-result` 20 MB, `/lab-results/upload` 10 MB, scans 8 MB, verification documents per `maxFileBytes()`. Oversize is 413 and disallowed type 400, before the handler runs.
- Not done here: sniffing the file bytes on `/upload/*` (the type is still the client-declared one there), and moving stored documents out of the database (see the audit, F-12).

## Socket origins (chat and notifications)

Both socket gateways no longer answer CORS with `*`. They use the same allow-list as the HTTP API (`FRONTEND_URL`, comma separated, plus `http://localhost:3000` and the existing vercel pattern, see section 2), read on every handshake. A browser page on another origin is also disconnected on connect (the WebSocket transport is not covered by CORS). A connection with no `Origin` header (the mobile app) is unaffected: it is authenticated by the token, which is verified on connect (signature, active user, token version, live session) and re-checked on every event. Telemedicine has no socket of its own; its room routes are plain HTTP and already behind login.

## Inbound webhooks

- Each webhook has its own secret: `WEBHOOK_SECRET_MTN`, `WEBHOOK_SECRET_HOSPITAL`, `WEBHOOK_SECRET_MOCK` (sandbox settlement), `WEBHOOK_SECRET_PHARMACY_FULFILLMENT` (min 16 characters in staging and production). A leaked secret opens one webhook only. Compared in constant time; unset means closed.
- Until every per-webhook secret is set, the shared `WEBHOOK_SECRET` is accepted as a fallback (one warning per webhook in the log). Setting `WEBHOOK_ALLOW_SHARED_SECRET=false` turns the fallback off. **Owner decision:** set the four secrets on Render, tell each sender its secret, then turn the fallback off.
- Two ways to authenticate: `X-Webhook-Secret` header, or `X-Signature` = HMAC-SHA256 hex of the raw body. If the sender also sends `X-Webhook-Timestamp` (unix seconds or ms), it must be within `WEBHOOK_REPLAY_WINDOW_SEC` (default 300) and the HMAC then covers `"<timestamp>.<raw body>"`. Senders that cannot sign a timestamp keep working with the old rules; replay protection for them is the idempotency below.
- Hospital payment webhook (`POST /payments/webhook/hospital`) now requires `transactionRef`, `amount` and `currency`. The amount must equal what the invoice asks of the payer (the patient's share on an insured invoice) and the currency must be RWF, otherwise nothing changes and the answer is `{status:"failed"}`. Each `transactionRef` is recorded once in `webhook_events` (unique per provider): a repeat delivery is acknowledged without a second settlement, and the same reference cannot settle another invoice. The mobile-money webhook already checked amount and currency.

## Error alerts and audit rows (500 errors)

- The e-mail to the super admin escapes everything it prints (path, correlation id, message, stack, app name) and links to the first `FRONTEND_URL` origin only.
- The `HTTP_500` audit row, the chat-channel alert and the e-mail receive sanitised text (`src/common/filters/error-text.ts`): Prisma errors are cut to the reason without the call arguments, raw query failures keep only the driver code (no SQL, no values), e-mail addresses, long numbers and tokens are masked, and stacks lose absolute home paths. The full unredacted error still goes to the server log only.
- `GET /diagnostics/orders/:id/secure-file` (secure file) returns the stored file of an authorised caller instead of a made-up storage URL with an example key. Files are stored with the order (data URI), so `secureUrl` now holds that content; `expiresAt` is only a hint for clients about how long to keep it.

## Refresh token cookie for the web app (additive)

**What exists.** `POST /auth/login`, `POST /auth/refresh` and `POST /auth/logout` can also manage an HttpOnly refresh cookie `evuze_rt` (`Secure; HttpOnly; SameSite=None; Path=/api/auth`, lifetime = the refresh token's). It is set (login, refresh) or cleared (logout) only when the request's `Origin` is a configured web origin: `WEB_COOKIE_ORIGINS` (comma separated, exact `https://` origins, `http://localhost[:port]` allowed), else `FRONTEND_URL`. The wildcard vercel pattern never qualifies. The JSON body still returns `accessToken` and `refreshToken` exactly as before, and a request with no `Origin` (the mobile app) is unchanged: no cookie, bearer refresh token in the `Authorization` header.

**CSRF design.** `SameSite=None` means the browser sends the cookie on cross-site requests, so `/auth/refresh` accepts the cookie only when all of these hold: no `Authorization` header (a bearer request never falls back to the cookie); `Origin` is exactly one of the web origins; and the request carries `X-Evuze-Client: web`. A cross-site form or image cannot set that header, and a cross-site script can only send it after a CORS preflight, which only the web origins pass. The cookie is HttpOnly (not readable by scripts), Secure, and limited to `/api/auth`, so it never travels with normal API calls. Each refresh rotates the token and the cookie; replaying an older token ends the session (existing behaviour). Logout needs the access token (bearer) as before.

**CORS.** `Access-Control-Allow-Credentials: true` is now sent only to those exact web origins. Other allowed origins (localhost, `*.vercel.app` previews) still get CORS for bearer calls but no credentials, so a browser will not send or accept cookies for them. `X-Evuze-Client` is an allowed request header.

**What the web app must change (later cut-over).**
1. Call login/refresh/logout with `credentials: 'include'` (fetch) or `withCredentials: true` (axios).
2. Refresh by `POST /api/auth/refresh` with header `X-Evuze-Client: web` and no `Authorization` header; take the new `accessToken` from the body. Keep the access token in memory, not in a JS-readable cookie.
3. Stop storing the refresh token (ignore `refreshToken` in the body) once the cookie is in use; delete the old JS cookie/localStorage copy.
4. Logout: call `POST /api/auth/logout` (bearer access token, `credentials: 'include'`) so the cookie is cleared.
5. Make sure the web origin is listed in `FRONTEND_URL` or `WEB_COOKIE_ORIGINS` on the API, served over https. Browsers that block third-party cookies (Safari, some Chrome settings) will not keep a `SameSite=None` cookie when the web app and the API are on different sites; the cut-over is only safe when both share a registrable domain (for example `app.example.org` and `api.example.org`) or after testing the target browsers. Until then keep the bearer flow.

Not covered: other routes that return tokens (registration, email verification, password change) do not set the cookie yet.

## Consent before registering an existing patient (F-08)

**Behaviour.** A hospital cannot link an existing patient who has no prior link to it unless the patient gives a one-time code (6 digits, CSPRNG, 10 minutes, 5 attempts, resend cooldown, hourly limits per patient / patient+hospital / staff user). The code goes to the patient only (transient socket event, plus email if configured; the stored in-app notification has no code). Staff never see the code; the response does not reveal whether delivery worked. Verifying returns a single-use token (24 h) bound to patient, hospital and the requesting staff user; the register call spends it in the same transaction as the registration.

**Residual risks and decisions.**
- The code is stored only as `HMAC-SHA256(key, challengeId:code)`; `CONSENT_HMAC_KEY` (falls back to `JWT_SECRET`). Rotating the key invalidates open challenges only.
- A patient with no connected app and no working email cannot receive the code; staff then cannot register them (intended: no consent, no link). Resend is cooldown-gated.
- Patients with an existing link (appointment, admission, prescription, invoice) skip consent: they already have a relationship with that hospital.
- Revoking a hospital link from the patient side is not built; the read-only list is `GET /patient-portal/linked-hospitals`. Revocation needs a retention policy for existing medical records.
- Details and API contract: `docs/CONSENT.md`.

## Legacy documents moved out of the database (F-12 rest)

Base64 documents (registration certificates, licences, prescription images, diagnostic files, leave attachments) can now live in document storage instead of Postgres. Reads prefer the stored object and fall back to the old column; `/upload/*` verifies magic numbers; a script copies, verifies and only then (separate `--finalize` run) clears the old values. Procedure, column list and residual risks: `docs/LEGACY-DOCUMENTS.md`.

## Sign-up documents (verification slots)

Sign-up no longer requires base64 documents (F-12 follow-up). When document storage is configured, a legacy base64 field sent at sign-up is validated by magic number (PDF/JPEG/PNG/WebP, client mime ignored) and the 5 MB limit BEFORE the account is created, then stored as a private R2 object through the verification module instead of in the database. Document content is never logged or put in audit metadata (ids and slot names only). If storage is not configured, or storing fails, the old column behaviour is kept so no applicant is lost. The legacy fields and the 15 MB body limit on the three sign-up routes stay until the web forms stop sending base64 (removal plan in docs/VERIFICATION.md).

## Doctor removal is a safe off-boarding (F-26 part)

`DELETE /doctors/:id` no longer hard-deletes the doctor row (which could fail on existing appointments or silently cascade into diagnostic orders and record-access logs). It now deactivates the account, marks the staff record inactive, cancels FUTURE active appointments and notifies the patients, rejects pending leave requests, bumps `tokenVersion`, deletes sessions, and writes a `DOCTOR_REMOVED` audit row. Prescriptions, past appointments, diagnostic orders and access logs are kept. Paid cancelled visits are flagged to the hospital admin for a manual refund review (no automatic money movement). Removed doctors drop out of the public lists and cannot be booked. No schema change.
