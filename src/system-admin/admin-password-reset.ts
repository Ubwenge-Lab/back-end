/**
 * Core of scripts/reset-admin-password.ts (kept in src/ so it is unit-tested and linted).
 *
 * Only SUPER_ADMIN and SYSTEM_ADMIN accounts can be reset here. The password is never logged,
 * returned or written to the audit row.
 */
import * as bcrypt from 'bcrypt';
import { validateSync } from 'class-validator';
import { ResetPasswordDto } from '../auth/dto/reset-password.dto';

export const ADMIN_RESET_ROLES = ['SUPER_ADMIN', 'SYSTEM_ADMIN'] as const;
export const ADMIN_PASSWORD_MIN_LENGTH = 12;
/** Same cost the auth service uses for change/reset-password and the seed. */
export const ADMIN_PASSWORD_HASH_ROUNDS = 10;
export const ADMIN_PASSWORD_RESET_ACTION = 'ADMIN_PASSWORD_RESET';

/** Minimal slice of PrismaClient this tool needs (so tests can pass a fake). */
export interface AdminResetDb {
  user: {
    findMany(args: any): Promise<any[]>;
    findFirst(args: any): Promise<any>;
    update(args: any): Promise<any>;
  };
  authSession: {
    count(args: any): Promise<number>;
    deleteMany(args: any): Promise<any>;
  };
  auditLog: { create(args: any): Promise<any> };
  $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T>;
}

/** Returns a reason the password is unacceptable, or null. Reuses the DTO validator. */
export function passwordPolicyError(password: string): string | null {
  if (
    typeof password !== 'string' ||
    password.length < ADMIN_PASSWORD_MIN_LENGTH
  ) {
    return `password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters`;
  }
  const dto = Object.assign(new ResetPasswordDto(), {
    email: 'x@example.com',
    resetCode: '000000',
    newPassword: password,
    confirmPassword: password,
  });
  const errors = validateSync(dto).filter((e) => e.property === 'newPassword');
  if (errors.length) {
    return (
      Object.values(errors[0].constraints ?? {})[0] ??
      'password does not meet the policy'
    );
  }
  return null;
}

export async function listAdmins(db: AdminResetDb) {
  const users = await db.user.findMany({
    where: { role: { in: [...ADMIN_RESET_ROLES] } },
    select: {
      id: true,
      email: true,
      role: true,
      isActive: true,
      isVerified: true,
      tokenVersion: true,
    },
    orderBy: { email: 'asc' },
  });
  const out = [];
  for (const u of users) {
    out.push({
      ...u,
      sessions: await db.authSession.count({ where: { userId: u.id } }),
    });
  }
  return out;
}

export type ResetOutcome =
  | { ok: true; email: string; role: string; applied: boolean }
  | { ok: false; reason: string };

export async function resetAdminPassword(
  db: AdminResetDb,
  opts: { email: string; password: string; apply: boolean },
): Promise<ResetOutcome> {
  const email = (opts.email ?? '').trim();
  if (!email) return { ok: false, reason: 'email is required' };
  const user = await db.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: { id: true, email: true, role: true },
  });
  if (!user) return { ok: false, reason: 'no such user' };
  if (!(ADMIN_RESET_ROLES as readonly string[]).includes(user.role)) {
    return { ok: false, reason: 'user is not a SUPER_ADMIN or SYSTEM_ADMIN' };
  }
  // A dry run only checks the account; the password is not needed.
  if (!opts.apply)
    return { ok: true, email: user.email, role: user.role, applied: false };
  const policy = passwordPolicyError(opts.password);
  if (policy) return { ok: false, reason: policy };

  const hash = await bcrypt.hash(opts.password, ADMIN_PASSWORD_HASH_ROUNDS);
  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: {
        password: hash,
        isActive: true,
        refreshToken: null,
        verificationCode: null,
        verificationCodeExpiry: null,
        tokenVersion: { increment: 1 },
      },
    });
    await tx.authSession.deleteMany({ where: { userId: user.id } });
    await tx.auditLog.create({
      data: {
        actorRole: 'CLI',
        targetId: user.id,
        targetType: 'User',
        action: ADMIN_PASSWORD_RESET_ACTION,
        outcome: 'SUCCESS',
        metadata: { tool: 'reset-admin-password', role: user.role },
      },
    });
  });
  return { ok: true, email: user.email, role: user.role, applied: true };
}
