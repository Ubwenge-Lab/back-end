import { PrismaClient } from '@prisma/client';
import { sanitizeErrorText, sanitizeStack } from './error-text';

/** Real Postgres errors through the sanitiser. Skipped unless PG_INTEGRATION_URL is set. */
const url = process.env.PG_INTEGRATION_URL;
const d = url ? describe : describe.skip;

d('error text from real Prisma / Postgres failures', () => {
  let prisma: PrismaClient;
  const email = `etx${Date.now()}@example.test`;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    await prisma.user.create({ data: { email, password: 'x', role: 'PATIENT' as any } });
  });
  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email } });
    await prisma.$disconnect();
  });

  it('a unique-constraint error loses the call and the values', async () => {
    const err: any = await prisma.user
      .create({ data: { email, password: 'x', role: 'PATIENT' as any } })
      .catch((e) => e);
    const out = sanitizeErrorText(err.message);
    expect(out).not.toContain(email);
    expect(out).toMatch(/Unique constraint/);
    expect(sanitizeStack(err.stack)).not.toContain(email);
  });

  it('a failing raw query loses the SQL and the literal values', async () => {
    const err: any = await prisma
      .$queryRawUnsafe(`SELECT no_such_column FROM users WHERE email = '${email}'`)
      .catch((e) => e);
    const out = sanitizeErrorText(err.message);
    expect(out).not.toContain(email);
    expect(out).not.toMatch(/SELECT|FROM users/i);
  });
});
