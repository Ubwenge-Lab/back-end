import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import {
  listAdmins,
  passwordPolicyError,
  resetAdminPassword,
  AdminResetDb,
} from './admin-password-reset';

// Passwords are generated per run so no secret-like literal lives in the repo.
const strong = () => `Aa1!${randomBytes(9).toString('hex')}`;

function fakeDb(users: any[]) {
  const calls = {
    updates: [] as any[],
    sessionDeletes: [] as any[],
    audits: [] as any[],
  };
  const db: AdminResetDb = {
    user: {
      findMany: async () =>
        users.filter((u) => ['SUPER_ADMIN', 'SYSTEM_ADMIN'].includes(u.role)),
      findFirst: async ({ where }: any) =>
        users.find(
          (u) => u.email.toLowerCase() === where.email.equals.toLowerCase(),
        ) ?? null,
      update: async (a: any) => calls.updates.push(a),
    },
    authSession: {
      count: async () => 2,
      deleteMany: async (a: any) => calls.sessionDeletes.push(a),
    },
    auditLog: { create: async (a: any) => calls.audits.push(a) },
    $transaction: async (fn: any) => fn(db),
  };
  return { db, calls };
}

const users = [
  { id: 'u1', email: 'admin@evuze.rw', role: 'SUPER_ADMIN' },
  { id: 'u2', email: 'sysadmin@evuze.rw', role: 'SYSTEM_ADMIN' },
  { id: 'u3', email: 'alice@patient.com', role: 'PATIENT' },
];

describe('admin password reset', () => {
  it('enforces the policy (min 12 + DTO regex)', () => {
    expect(passwordPolicyError('Aa1!short')).toMatch(/at least 12/);
    expect(passwordPolicyError('alllowercase12345')).toBeTruthy();
    expect(passwordPolicyError('NOLOWERCASE12345')).toBeTruthy();
    expect(passwordPolicyError(strong())).toBeNull();
  });

  it('refuses non-admin roles and unknown users, writing nothing', async () => {
    const { db, calls } = fakeDb(users);
    const a = await resetAdminPassword(db, {
      email: 'alice@patient.com',
      password: strong(),
      apply: true,
    });
    const b = await resetAdminPassword(db, {
      email: 'nobody@x.rw',
      password: strong(),
      apply: true,
    });
    expect(a).toEqual({
      ok: false,
      reason: expect.stringContaining('not a SUPER_ADMIN'),
    });
    expect(b.ok).toBe(false);
    expect(calls.updates).toHaveLength(0);
    expect(calls.audits).toHaveLength(0);
  });

  it('rejects a weak password', async () => {
    const { db, calls } = fakeDb(users);
    const r = await resetAdminPassword(db, {
      email: 'admin@evuze.rw',
      password: 'weak',
      apply: true,
    });
    expect(r.ok).toBe(false);
    expect(calls.updates).toHaveLength(0);
  });

  it('dry run writes nothing', async () => {
    const { db, calls } = fakeDb(users);
    const r = await resetAdminPassword(db, {
      email: 'admin@evuze.rw',
      password: strong(),
      apply: false,
    });
    expect(r).toMatchObject({ ok: true, applied: false });
    expect(calls.updates).toHaveLength(0);
  });

  it('apply hashes (bcrypt cost 10), revokes sessions, audits without the password', async () => {
    const { db, calls } = fakeDb(users);
    const pw = strong();
    const r = await resetAdminPassword(db, {
      email: 'ADMIN@evuze.rw',
      password: pw,
      apply: true,
    });
    expect(r).toMatchObject({
      ok: true,
      applied: true,
      email: 'admin@evuze.rw',
    });
    const data = calls.updates[0].data;
    expect(await bcrypt.compare(pw, data.password)).toBe(true);
    expect(bcrypt.getRounds(data.password)).toBe(10);
    expect(data).toMatchObject({
      isActive: true,
      refreshToken: null,
      tokenVersion: { increment: 1 },
    });
    expect(calls.sessionDeletes[0]).toEqual({ where: { userId: 'u1' } });
    expect(calls.audits[0].data).toMatchObject({
      action: 'ADMIN_PASSWORD_RESET',
      targetId: 'u1',
    });
    expect(JSON.stringify(calls.audits)).not.toContain(pw);
  });

  it('list never returns hashes', async () => {
    const { db } = fakeDb(users);
    const l = await listAdmins(db);
    expect(l.map((x) => x.email)).toEqual([
      'admin@evuze.rw',
      'sysadmin@evuze.rw',
    ]);
    expect(JSON.stringify(l)).not.toContain('password');
  });
});
