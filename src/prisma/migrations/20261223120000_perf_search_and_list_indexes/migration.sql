-- Performance indexes (additive only, idempotent). See docs/PERF-NOTES.md.
--
-- NOTE ON LOCKING: plain CREATE INDEX takes a SHARE lock on the table while it builds
-- (reads continue, writes to that table block). Prisma runs each migration inside a
-- transaction, so CREATE INDEX CONCURRENTLY is not available here. Tables are small on
-- staging (~10^2 - 10^4 rows: build time well under a second). On a large production
-- database, build these by hand first with CREATE INDEX CONCURRENTLY IF NOT EXISTS
-- (same names) and this migration then becomes a no-op.
--
-- pg_trgm ships with Postgres contrib (available on Neon, Supabase, RDS and stock
-- Postgres images). Creating it needs CREATE privilege on the database (Neon: ok for the
-- owner role).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Substring search: Prisma `contains` + `mode: 'insensitive'` generates ILIKE '%term%',
-- which a btree cannot serve. GIN trigram indexes can. Used by /medications/suggest,
-- /medications/search, /availability and /availability/public. `category` is indexed too
-- because /medications/search ORs name/chemicalName/category: Postgres can only use
-- a BitmapOr when every branch of the OR is indexed.
CREATE INDEX IF NOT EXISTS "medications_name_trgm_idx"
  ON "medications" USING GIN ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "medications_chemicalname_trgm_idx"
  ON "medications" USING GIN ("chemicalName" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "medications_category_trgm_idx"
  ON "medications" USING GIN ("category" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "medication_registry_generic_trgm_idx"
  ON "medication_registry" USING GIN ("genericName" gin_trgm_ops);

-- GET /notifications: WHERE "userId" = $1 ORDER BY "createdAt" DESC (userId was unindexed).
CREATE INDEX IF NOT EXISTS "notifications_userId_createdAt_idx"
  ON "notifications" ("userId", "createdAt" DESC);

-- GET /orders/my-orders: WHERE "patientId" = $1 ORDER BY "createdAt" DESC.
-- (The older single-column orders_patientId_idx is left in place: additive migration.)
CREATE INDEX IF NOT EXISTS "orders_patientId_createdAt_idx"
  ON "orders" ("patientId", "createdAt" DESC);
