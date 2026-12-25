/**
 * Resets the password of a SUPER_ADMIN or SYSTEM_ADMIN account. Run by the OWNER in their own
 * shell, with DATABASE_URL and DIRECT_URL exported from the database dashboard (never in chat/files).
 *
 *   LIST the two accounts:  npx ts-node scripts/reset-admin-password.ts --list
 *   DRY RUN (default):      npx ts-node scripts/reset-admin-password.ts --email <email>
 *   APPLY:                  npx ts-node scripts/reset-admin-password.ts --email <email> --apply --confirm-host=<db host>
 *
 * The new password is read from a hidden prompt (twice), or from env NEW_ADMIN_PASSWORD for
 * non-interactive use. It is never printed or stored. Output is only "ok" or "FAIL: <reason>".
 */
import 'reflect-metadata';
import { PrismaClient } from '@prisma/client';
import {
  listAdmins,
  resetAdminPassword,
  AdminResetDb,
} from '../src/system-admin/admin-password-reset';

function arg(name: string): string | undefined {
  const i = process.argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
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

/** Reads a line from the terminal without echoing it. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      return reject(new Error('no terminal for a hidden prompt (set NEW_ADMIN_PASSWORD instead)'));
    }
    process.stderr.write(prompt);
    let buf = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stderr.write('\n');
          return resolve(buf);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stderr.write('\n');
          return reject(new Error('cancelled'));
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<number> {
  const host = dbHost();
  if (!host || !process.env.DIRECT_URL) {
    console.error('FAIL: DATABASE_URL and DIRECT_URL must both be exported');
    return 2;
  }
  const prisma = new PrismaClient();
  try {
    const db = prisma as unknown as AdminResetDb;

    if (arg('list') === 'true') {
      for (const a of await listAdmins(db)) {
        console.log(
          `${a.email}  role=${a.role}  active=${a.isActive}  verified=${a.isVerified}  tokenVersion=${a.tokenVersion}  sessions=${a.sessions}`,
        );
      }
      return 0;
    }

    const email = arg('email');
    const apply = arg('apply') === 'true';
    if (!email || email === 'true') {
      console.error('FAIL: --email <email> is required');
      return 2;
    }
    if (apply && arg('confirm-host') !== host) {
      console.error(`FAIL: pass --confirm-host=${host} to confirm this is the database you mean`);
      return 2;
    }

    let password = process.env.NEW_ADMIN_PASSWORD ?? '';
    if (!password && apply) {
      password = await readHidden('New password: ');
      const again = await readHidden('Repeat password: ');
      if (password !== again) {
        console.error('FAIL: passwords do not match');
        return 1;
      }
    }
    const r = await resetAdminPassword(db, { email, password, apply });
    if ('reason' in r) {
      console.error(`FAIL: ${r.reason}  (${email})`);
      return 1;
    }
    console.log(r.applied ? `ok  ${r.email}` : `ok (dry run, nothing written; add --apply)  ${r.email}`);
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : 'unexpected error'}`);
    process.exit(1);
  },
);
