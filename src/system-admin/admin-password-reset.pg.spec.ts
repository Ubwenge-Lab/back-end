/**
 * Real-Postgres check of the admin password reset. Skipped unless RESET_PG_SPEC_URL points at a
 * SCRATCH database that already has the migrations applied (never a shared one).
 */
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { listAdmins, resetAdminPassword } from './admin-password-reset';

const url = process.env.RESET_PG_SPEC_URL;
const d = url ? describe : describe.skip;

d('admin password reset (real Postgres)', () => {
  let prisma: PrismaClient;
  const sfx = randomBytes(4).toString('hex');
  const adminEmail = `reset-admin-${sfx}@example.test`;
  const patientEmail = `reset-patient-${sfx}@example.test`;
  let adminId: string;
  let patientId: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    const old = await bcrypt.hash(randomBytes(8).toString('hex'), 4);
    const a = await prisma.user.create({
      data: {
        email: adminEmail,
        password: old,
        role: 'SUPER_ADMIN',
        isActive: false,
        isVerified: true,
        refreshToken: 'x',
      },
    });
    adminId = a.id;
    const p = await prisma.user.create({
      data: { email: patientEmail, password: old, role: 'PATIENT' },
    });
    patientId = p.id;
    await prisma.authSession.create({
      data: {
        userId: adminId,
        refreshHash: 'h',
        expiresAt: new Date(Date.now() + 1e6),
      },
    });
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: { targetId: { in: [adminId, patientId] } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [adminId, patientId] } },
    });
    await prisma.$disconnect();
  });

  it('refuses a patient and lists only admins', async () => {
    const pw = `Aa1!${randomBytes(9).toString('hex')}`;
    const r = await resetAdminPassword(prisma, {
      email: patientEmail,
      password: pw,
      apply: true,
    });
    expect(r.ok).toBe(false);
    const l = await listAdmins(prisma);
    expect(l.some((x) => x.email === adminEmail)).toBe(true);
    expect(l.some((x) => x.email === patientEmail)).toBe(false);
  });

  it('dry run changes nothing; apply resets, revokes, audits', async () => {
    const pw = `Aa1!${randomBytes(9).toString('hex')}`;
    const before = await prisma.user.findUnique({ where: { id: adminId } });
    await resetAdminPassword(prisma, {
      email: adminEmail,
      password: pw,
      apply: false,
    });
    expect(
      (await prisma.user.findUnique({ where: { id: adminId } })).password,
    ).toBe(before.password);

    const r = await resetAdminPassword(prisma, {
      email: adminEmail,
      password: pw,
      apply: true,
    });
    expect(r).toMatchObject({ ok: true, applied: true });
    const after = await prisma.user.findUnique({ where: { id: adminId } });
    expect(await bcrypt.compare(pw, after.password)).toBe(true);
    expect(after.isActive).toBe(true);
    expect(after.refreshToken).toBeNull();
    expect(after.tokenVersion).toBe(before.tokenVersion + 1);
    expect(await prisma.authSession.count({ where: { userId: adminId } })).toBe(
      0,
    );
    const audit = await prisma.auditLog.findMany({
      where: { targetId: adminId, action: 'ADMIN_PASSWORD_RESET' },
    });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(pw);
  });
});
