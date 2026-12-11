# Migrations

`0_init` is a **baseline**: the whole schema in one migration, generated from
`schema.prisma` with

    prisma migrate diff --from-empty --to-schema-datamodel src/prisma/schema.prisma --script

## Why it is a squash

The original history could not build a database from zero. `20260713200600` ran
`ALTER TYPE "DiagnosticStatus" ...` while no migration created that type, and it also
referenced a `diagnostic_orders` table nothing created - so `migrate deploy` died part
way through on an empty database. That is why CI ran `db push` instead of migrations.

The 29 files it replaced are in git history (`git log --diff-filter=D -- src/prisma/migrations`),
not in the tree.

## Existing databases

A database built with the old history already has the schema, so record the baseline
as applied rather than re-running it:

    node node_modules/prisma/build/index.js migrate resolve --applied 0_init

`npm run db:bootstrap` does this automatically: it tries `migrate deploy`, and on
P3005 (schema already present) resolves `0_init` and retries.

## New changes

`migrate dev --name <what_changed>` as usual. The history is healthy from here.
