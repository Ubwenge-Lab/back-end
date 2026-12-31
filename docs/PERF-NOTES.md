# Performance notes (owner decisions needed)

Source: perf audit of 2026-12-23 (measured on a local API + scratch Postgres with ~40k medications, 814 branches, 60k orders, 60k notifications; nothing was run against staging). Budget assumption: **no budget, free options only**. Nothing in this file is enabled; the Dockerfile boot path and Render settings were deliberately left unchanged.

Already shipped from the audit: CORS preflight caching (#211), `getPharmacyStatus` without per-branch Intl (#212), trigram/list indexes (#213), bounded `my-orders`/`notifications` (#215), bounded staff lists + summary endpoints (see section 3), parallel principal lookup (#216). A keep-warm workflow is in #214 (`.github/workflows/keep-warm.yml`): not repeated here.

## 1. Cold start

Observed by the owner on Render free: 60-70 s to first response after sleep. Components I could measure locally (not on Render, which I did not touch):

| step | audit run (idle desktop) | re-measured 2026-12-23 (desktop busy with other jobs, load avg ~10) |
|---|---|---|
| `npx prisma migrate deploy` with nothing to apply | 4.3 s | 29.7 s |
| `node dist/main.js` until `/health/live` answers | 4.1 s | 7.6 s |

The second column is inflated by machine load, but it shows the shape: on a fraction of a CPU (Render free = 0.1 CPU, 512 MB) both steps are several times slower than on a laptop. `migrate deploy` is in the container start command (`Dockerfile`: `npx prisma migrate deploy && node dist/main.js`) and runs on every wake-up even with no new migration; it also has to wake Neon and open a direct connection first. Neon free auto-suspends after about 5 idle minutes, adding a wake-up to the first query.

Client timeouts make it worse: web axios 15 s (one GET retry), Flutter 15 s connect/receive, so a user gives up at ~30 s, before a 60 s wake-up finishes.

### Options (free first), with risk

1. **Keep warm (already in #214).** A 10-minute ping of `/api/health/live` stops Render sleeping. Risks: GitHub scheduled workflows can be delayed or paused (repos with no activity for 60 days get schedules disabled), Render's free monthly hours (750 h) fit exactly one always-on service but rules change; use `/health/live` (no DB touch) rather than `/health/ready` so Neon can still suspend and its compute hours are not burned. Does not help the first request after a deploy.
2. **Wake early from the clients.** Fire-and-forget `GET /api/health/live` on web landing/login mount and Flutter splash, show "waking up the server, up to a minute" copy, raise the first-call timeout to ~75 s. Zero infra, low risk; only helps users who open the app before they act.
3. **Move `prisma migrate deploy` out of the boot path.** Run it in CI (GitHub Actions, using `DIRECT_URL`) before/at deploy and start with `node dist/main.js` only. Saves the migrate time on every wake-up (4-30 s depending on CPU). Risk: medium. The app could start before its migration ran (new code against old schema); mitigate by ordering: Render deploy hook triggered only after the migrate job succeeds, and keeping migrations additive/backward compatible (already the policy). Also a failed migration no longer blocks boot, so monitor the CI job. Free.
4. **Run migrations only when needed.** Keep it in the start command but guard it: compare `prisma migrate status` exit code first, or skip when an env flag `SKIP_MIGRATE=1` is set after the first successful deploy. Smaller change than (3), smaller gain (status still connects to Neon). Risk: forgetting to unset the flag when a migration ships.
5. **Edge cache for public GETs.** Cloudflare free in front of the API (needs a custom domain) caching `GET /pharmacies/locations/public`, `/pharmacies`, `/medications/suggest` for 30-60 s: visitors get answers with no cold start for cached routes and no 0.5 s trip to Virginia. Risk: stale data up to the TTL; never cache authenticated routes (they now send `private, no-store` where bounded). The three routes are already allow-listed public-safe (#207).
6. **Region.** Render has no African region; Frankfurt is closer to Rwanda than Virginia and Neon has Frankfurt, but both must move together (a split adds a cross-ocean hop to every DB query) and neither can be moved in place (new service + data copy). The gain is real (~100-150 ms RTT) but smaller than the fixes above; not recommended before them. Risk: high effort, downtime window.
7. Paid (out of scope given no budget): Render Starter (always on), Neon paid (no auto-suspend).

Suggested order with zero budget: (1, already open) -> 2 -> 3 -> 5 -> 6 only if still needed.

Neon connection hygiene (needs a look in the Render dashboard; I did not read any `.env`): pooled `DATABASE_URL` should carry `?pgbouncer=true&connection_limit=5&pool_timeout=20&connect_timeout=15` (the long connect timeout helps when Neon is waking); `DIRECT_URL` unpooled for migrations.

## 2. Redis / in-process caching opportunities (NOT enabled)

Today Redis is used only for rate-limit counters (`common/throttling/redis-throttler.storage.ts`, falls back to in-memory when `REDIS_URL` is empty). Nothing else is cached. Because no Redis is provisioned on the free plan, start with a small **in-process TTL cache** (a `Map` with expiry, or `cache-manager` memory store); move to Redis only if the API runs more than one instance or the cache must survive restarts. In a multi-instance setup an in-process cache only serves staleness up to its TTL per instance (acceptable for the rows below, **not** for auth).

| route | key | suggested TTL | invalidation |
|---|---|---|---|
| `GET /pharmacies/locations/public` | none (global; compute open/closed per request from the cached rows) | 60 s | clear on pharmacy/branch approve, reject, update, operating-hours change |
| `GET /pharmacies/locations` (authenticated) | same rows as above | 60 s (rows only; map to DTO per request) | same |
| `GET /pharmacies`, `/pharmacies/nearby` | cached approved pharmacy/branch list; distance computed per request | 60 s | same |
| `GET /medications/suggest`, `/medications/search` | normalised query (+ limit) | 30-60 s | none needed (expire); already `Cache-Control: public, max-age=60` for suggest |
| `GET /availability/public` | normalised query + coordinates rounded to ~500 m + radius | 30 s | none (stock staleness of 30 s matches the mobile app's own assumption) |
| doctor and hospital lists | query + filters | 60 s | clear on create/update/approve |

Rules: never cache per-user data (orders, notifications, profile); cache only data that is already public-safe; keep TTLs short; every cache must have a size cap; log hit rate before trusting it. Expected gain: removes the DB hit from the hottest public routes (these are already ~10x faster after #213) and flattens CPU spikes on Render free.

### Auth principal cache: why it was not done
Caching the resolved principal per (userId, sessionId) would save the 2-4 queries every authenticated request makes, but it conflicts with immediate per-device logout (`docs/SECURITY-NOTES.md`): principals are invalidated from many places (logout, password change/reset, refresh replay, staff deactivation, `users.isActive`, staff/hospital-staff status, branch rejection, session pruning) and an in-memory cache is per instance. #216 runs the lookups in parallel instead. If a cache is ever wanted: add one `invalidatePrincipal(userId[, sessionId])` called from every writer above, back it with Redis so every instance sees the invalidation (or use a TTL of a few seconds and accept that window explicitly), and keep the revocation specs in `principal-validator.revocation.spec.ts` green.

## 3. Still open from the audit (not done in this series)
- **Done (staff lists):** `GET /orders/pharmacy-orders` and `GET /prescriptions/branch` now use the #215 contract (default 100, max 200, `limit` + `cursor`, array body, `X-Total-Count` / `X-Next-Cursor`, `Cache-Control: private, no-store`, same newest-first order). `GET /medications/pharmacy/my-medications` has **opt-in** paging only (no `limit`/`cursor` = whole list as before) because the inventory and POS screens search it client-side. EXPLAIN on 60k orders / 30k prescriptions: the existing `(pharmacyId|branchId, createdAt)` indexes serve the page query (0.2-0.3 ms); `orders_patientId_idx` serves the summary; no new index.
- **Done (summaries):** `GET /orders/summary` (patient: `{ total, byStatus }`, every status present) and `GET /notifications/unread-count` (`{ unread }`), both `private, no-store`, count-only.
- **Skipped on purpose:** hospitals, specialties, departments, pharmacies/branches lists (small reference data); `GET /hospitals/:id/invoices`, `GET /audit-logs`, `GET /pharmacies/dashboard/patients` (already paged); `GET /medications/pharmacy/low-stock|out-of-stock` (subsets of inventory, same client-side use); reports (aggregates / XLSX exports).
- **Open decision, not bounded:** `GET /appointments` (hospital admin, super admin, doctor, patient) and `GET /hospitals/:id/patients`, `/staff`, `/drug-stock`, `/receptionist/appointments`. Appointments are sorted oldest-first, so a default cap of 100 would hide the newest/upcoming rows; they need a from/to or order contract first. Web staff pages that call `pharmacy-orders` (branch/staff/pharmacy dashboards, branch analytics, branches page, order workbench) and `prescriptions/branch` (branch + staff prescriptions) currently show only the newest 100 until they follow `X-Next-Cursor`.
- `/pharmacies/nearby` and `/availability` filter by distance in JavaScript after fetching every row / 400 unordered rows; bounding-box prefilter + `ORDER BY` before `take` (correctness as well as speed).
- Order creation does ~25 queries in a sequential loop.
