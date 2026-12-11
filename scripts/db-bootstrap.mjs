#!/usr/bin/env node
/**
 * Stand up a database.
 *
 * The old history could not build one: migrations referenced a `DiagnosticStatus`
 * enum and a `diagnostic_orders` table that no migration created, so `migrate deploy`
 * died part way through on an empty database. That history is archived in
 * `src/prisma/_migrations-pre-baseline/` and replaced by a single `0_init` baseline
 * generated from schema.prisma.
 *
 *   npm run db:bootstrap
 *
 * Fresh database: applies 0_init.
 * Database built with the old history: records 0_init as already applied, then
 * applies anything newer.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const prismaCli = path.join('node_modules', 'prisma', 'build', 'index.js');

function run(args, { allowFail = false } = {}) {
  const result = spawnSync(process.execPath, [prismaCli, ...args], { stdio: 'inherit' });
  if (result.status !== 0 && !allowFail) process.exit(result.status ?? 1);
  return result.status === 0;
}

console.log('\nApplying migrations ...');
if (run(['migrate', 'deploy'], { allowFail: true })) process.exit(0);

// P3005: the schema is already there (a database built before the baseline).
console.log('\nThe database already contains a schema — baselining against 0_init ...');
run(['migrate', 'resolve', '--applied', '0_init'], { allowFail: true });

if (!run(['migrate', 'deploy'], { allowFail: true })) {
  console.error('\nStill failing. If the schema has drifted, compare it first:');
  console.error('  prisma migrate diff --from-url $DIRECT_URL --to-schema-datamodel src/prisma/schema.prisma --script');
  process.exit(1);
}
