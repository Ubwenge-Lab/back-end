/**
 * Moves appointments.date between the two storage conventions (docs/TIMEZONE.md, docs/TIMEZONE-SWITCH.md):
 *   to-true-utc   (default)  WALL_AS_UTC -> TRUE_UTC : date = date - 2 h   (together with APPOINTMENT_TIME_MODE=TRUE_UTC)
 *   to-wall-as-utc           TRUE_UTC -> WALL_AS_UTC : date = date + 2 h   (rollback)
 *
 * Run by the OWNER in their own shell with DATABASE_URL and DIRECT_URL exported (never in chat or files).
 *   DRY RUN (default):  npx ts-node scripts/redate-appointments.ts [--direction to-true-utc|to-wall-as-utc]
 *   APPLY:              npx ts-node scripts/redate-appointments.ts --apply --confirm-host=<db host>
 *   ROLLBACK:           npx ts-node scripts/redate-appointments.ts --direction to-wall-as-utc --apply --confirm-host=<db host>
 *
 * Safety:
 *  - Marker: the one-row table `appointment_time_state` records the data state. A move only runs from the
 *    state it expects, so a second apply (or a rollback before an apply) is REFUSED, dry run included.
 *  - One transaction: the marker row is locked, appointments is locked against writes (reads continue), every
 *    row moves in one UPDATE, the result is verified (row count and sum of instants), the marker is updated.
 *    Any failure rolls everything back. A new booking made meanwhile simply waits for the lock.
 *  - Output has counts, dates and a few before/after pairs only: no ids, names or e-mails.
 *  - Other tables hold no appointment instants (reminder_log.sentAt, notifications.createdAt are real time;
 *    reminders are computed from appointments.date on every run, nothing is pre-scheduled).
 */
import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import {
  expectedStates,
  normaliseState,
  parseDirection,
  refusal,
  shiftHours,
} from '../src/common/time/redate-state';

function arg(name: string): string | undefined {
  const i = process.argv.findIndex(
    (a) => a === `--${name}` || a.startsWith(`--${name}=`),
  );
  if (i < 0) return undefined;
  const a = process.argv[i];
  if (a.includes('=')) return a.slice(a.indexOf('=') + 1);
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : 'true';
}

function dbHost(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : '-');

async function readState(
  q: Pick<PrismaClient, '$queryRaw'>,
): Promise<{ state: ReturnType<typeof normaliseState>; hasTable: boolean }> {
  const t = await q.$queryRaw<{ ok: boolean }[]>`
    SELECT to_regclass('public.appointment_time_state') IS NOT NULL AS ok`;
  if (!t[0]?.ok) return { state: 'WALL_AS_UTC', hasTable: false };
  const rows = await q.$queryRaw<{ mode: string }[]>`
    SELECT "mode" FROM appointment_time_state WHERE "id" = 1`;
  return { state: normaliseState(rows[0]?.mode), hasTable: true };
}

async function main() {
  const direction = parseDirection(arg('direction'));
  const hours = shiftHours(direction);
  const { from, to } = expectedStates(direction);
  const apply = arg('apply') === 'true';
  const prisma = new PrismaClient();
  try {
    const [{ n, min, max, crossing }] = await prisma.$queryRaw<
      { n: bigint; min: Date | null; max: Date | null; crossing: bigint }[]
    >`SELECT count(*) AS n, min("date") AS min, max("date") AS max,
             count(*) FILTER (WHERE (CASE WHEN ${hours} < 0
               THEN ("date" AT TIME ZONE 'UTC')::time < time '02:00'
               ELSE ("date" AT TIME ZONE 'UTC')::time >= time '22:00' END)) AS crossing
      FROM appointments`;
    const { state, hasTable } = await readState(prisma);
    console.log(`host: ${dbHost() || '(unknown)'}`);
    console.log(
      `data state (marker): ${state}${hasTable ? '' : '  [marker table missing: run prisma migrate deploy first]'}`,
    );
    console.log(
      `env APPOINTMENT_TIME_MODE of THIS shell: ${process.env.APPOINTMENT_TIME_MODE ?? '(unset)'} (informational only)`,
    );
    console.log(
      `appointments: ${n}, earliest stored: ${iso(min)}, latest: ${iso(max)}`,
    );
    console.log(
      `${direction}: every appointment date ${hours > 0 ? '+' : ''}${hours} h  (expects ${from} -> ${to})`,
    );
    if (Number(crossing) > 0) {
      console.log(
        `rows that change UTC day (${hours < 0 ? 'stored before 02:00 UTC move to the previous day' : 'stored from 22:00 UTC move to the next day'}): ${crossing}`,
      );
    }

    const refused = refusal(state, direction);
    const sample = refused
      ? []
      : await prisma.$queryRaw<{ before: Date; after: Date }[]>`
      SELECT "date" AS before, "date" + (${hours} * interval '1 hour') AS after
      FROM appointments ORDER BY "date" ASC LIMIT 5`;
    if (sample.length) {
      console.log('sample (earliest first), stored before -> after:');
      for (const s of sample)
        console.log(`  ${iso(s.before)} -> ${iso(s.after)}`);
    }
    if (refused) {
      console.log(refused);
      if (apply) throw new Error('refused (see above)');
      return;
    }
    if (!hasTable) {
      if (apply)
        throw new Error(
          'appointment_time_state is missing: run `npx prisma migrate deploy` first',
        );
      console.log(
        'NOTE: appointment_time_state is missing; --apply will refuse until `prisma migrate deploy` has run.',
      );
    }
    if (!apply) {
      console.log(
        'DRY RUN: nothing changed. Re-run with --apply --confirm-host=<db host>.',
      );
      return;
    }
    if (arg('confirm-host') !== dbHost() || !dbHost()) {
      throw new Error(
        '--confirm-host must equal the database host being modified',
      );
    }

    const moved = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`INSERT INTO appointment_time_state ("id", "mode") VALUES (1, ${from}) ON CONFLICT ("id") DO NOTHING`;
        // Lock the marker row, then block writes to appointments (reads keep working).
        const cur = await tx.$queryRaw<{ mode: string }[]>`
          SELECT "mode" FROM appointment_time_state WHERE "id" = 1 FOR UPDATE`;
        const again = refusal(normaliseState(cur[0]?.mode), direction);
        if (again) throw new Error(again);
        await tx.$executeRawUnsafe(
          'LOCK TABLE appointments IN SHARE ROW EXCLUSIVE MODE',
        );
        const [b] = await tx.$queryRaw<{ n: bigint; s: string | null }[]>`
          SELECT count(*) AS n, sum(extract(epoch FROM "date"))::text AS s FROM appointments`;
        const changed = await tx.$executeRaw`
          UPDATE appointments SET "date" = "date" + (${hours} * interval '1 hour')`;
        const [a] = await tx.$queryRaw<{ n: bigint; s: string | null }[]>`
          SELECT count(*) AS n, sum(extract(epoch FROM "date"))::text AS s FROM appointments`;
        const expectedSum = Number(b.s ?? 0) + Number(b.n) * hours * 3600; // sums of epoch seconds, exact in a double at this size
        if (
          Number(b.n) !== changed ||
          Number(a.n) !== changed ||
          Math.abs(Number(a.s ?? 0) - expectedSum) > 0.5
        ) {
          throw new Error(
            'verification failed (row count or sum of instants); rolled back',
          );
        }
        const entry = JSON.stringify({
          at: new Date().toISOString(),
          direction,
          rows: changed,
        });
        await tx.$executeRaw`
          UPDATE appointment_time_state
          SET "mode" = ${to}, "changedAt" = now(), "rowsMoved" = ${changed},
              "history" = "history" || ${entry}::jsonb
          WHERE "id" = 1`;
        return changed;
      },
      { timeout: 10 * 60_000, maxWait: 60_000 },
    );
    console.log(
      `ok: ${moved} appointments moved ${hours > 0 ? '+' : ''}${hours} h; data state is now ${to}`,
    );
    console.log(
      to === 'TRUE_UTC'
        ? 'Next: set APPOINTMENT_TIME_MODE=TRUE_UTC and redeploy NOW.'
        : 'Next: unset APPOINTMENT_TIME_MODE (or WALL_AS_UTC) and redeploy NOW.',
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(`FAIL: ${(e as Error).message}`);
  process.exit(1);
});
