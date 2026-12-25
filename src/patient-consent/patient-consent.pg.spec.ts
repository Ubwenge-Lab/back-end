import { PrismaClient } from '@prisma/client';
import { PatientConsentService } from './patient-consent.service';
import {
  CONSENT_CODE_TTL_MS,
  CONSENT_GRANT_TTL_MS,
  CONSENT_MAX_ATTEMPTS,
} from './patient-consent.constants';

/**
 * Real-Postgres check of the consent challenge: attempt cap under parallel guesses, expiry,
 * single use under parallel submissions, grant binding and rollback. Runs only when
 * PG_INTEGRATION_URL points at a scratch database with migrations applied; otherwise skipped.
 */
const url = process.env.PG_INTEGRATION_URL;
const d = url ? describe : describe.skip;

d('patient consent against real Postgres', () => {
  let prisma: PrismaClient;
  let svc: PatientConsentService;
  let now: number;
  let lastCode = '';
  const tag = `cs${Date.now()}`;
  let hospitalId: string;
  let otherHospitalId: string;
  let patientId: string;
  const staff = { userId: `${tag}-staff`, role: 'RECEPTIONIST' };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    now = Date.now();
    svc = new PatientConsentService(
      prisma as any,
      { log: async () => undefined } as any,
      {
        create: async () => ({}),
        pushTransient: (_u: string, _e: string, p: any) => {
          lastCode = p.code;
          return true;
        },
      } as any,
      { sendPatientConsentCode: async () => true } as any,
      { get: (k: string) => (k === 'JWT_SECRET' ? 'k'.repeat(32) : undefined) } as any,
    );
    svc.clock = () => new Date(now);
    const mkHospital = async (n: string) => {
      const u = await prisma.user.create({
        data: { email: `${tag}-${n}@example.test`, password: 'x', role: 'HOSPITAL_ADMIN' as any },
      });
      return (
        await prisma.hospital.create({
          data: { userId: u.id, name: `${tag}-${n}`, address: 'x', phone: '0' } as any,
        })
      ).id;
    };
    hospitalId = await mkHospital('h1');
    otherHospitalId = await mkHospital('h2');
    const pu = await prisma.user.create({
      data: { email: `${tag}-p@example.test`, password: 'x', role: 'PATIENT' as any },
    });
    patientId = (
      await prisma.patient.create({
        data: { userId: pu.id, firstName: 'A', lastName: 'B', phone: tag } as any,
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.patient.deleteMany({ where: { id: patientId } }); // cascades consents
    await prisma.hospital.deleteMany({ where: { id: { in: [hospitalId, otherHospitalId] } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  const fresh = async (user = staff, hid = hospitalId) => {
    // each case starts from a clean slate for the (patient, hospital) pair
    await prisma.patientLinkConsent.deleteMany({ where: { patientId } });
    const r = await svc.request(hid, patientId, user);
    return { id: r.challengeId, code: lastCode };
  };
  const wrongOf = (code: string) => (code === '000000' ? '111111' : '000000');
  const codeOf = (e: any) => e?.getResponse?.()?.code;

  it('stores only hashes', async () => {
    const { id, code } = await fresh();
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row!.codeHash).toBe(svc.hashCode(id, code));
  });

  it('parallel wrong guesses never exceed the attempt cap, then the challenge is locked', async () => {
    const { id, code } = await fresh();
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => svc.verify(hospitalId, id, wrongOf(code), staff)),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(row!.attempts).toBe(CONSENT_MAX_ATTEMPTS);
    expect(row!.status).toBe('LOCKED');
    await expect(svc.verify(hospitalId, id, code, staff)).rejects.toMatchObject({});
    const e: any = await svc.verify(hospitalId, id, code, staff).catch((x) => x);
    expect(codeOf(e)).toBe('CONSENT_LOCKED');
  });

  it('parallel correct submissions yield exactly one grant (single use)', async () => {
    const { id, code } = await fresh();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => svc.verify(hospitalId, id, code, staff)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(row!.status).toBe('GRANTED');
  });

  it('expired challenge is refused and a late grant is refused', async () => {
    const { id, code } = await fresh();
    const base = now;
    now = base + CONSENT_CODE_TTL_MS + 1000;
    const e: any = await svc.verify(hospitalId, id, code, staff).catch((x) => x);
    expect(codeOf(e)).toBe('CONSENT_EXPIRED');

    now = base;
    const f = await fresh();
    const g = await svc.verify(hospitalId, f.id, f.code, staff);
    now = base + CONSENT_GRANT_TTL_MS + 1000;
    const late: any = await prisma
      .$transaction((tx) =>
        svc.consumeGrant(tx as any, { token: g.consentToken, patientId, hospitalId, userId: staff.userId }),
      )
      .catch((x) => x);
    expect(codeOf(late)).toBe('CONSENT_REQUIRED');
    now = base;
  });

  it('a grant is spent exactly once under parallel registrations and is bound to hospital/user', async () => {
    const { id, code } = await fresh();
    const g = await svc.verify(hospitalId, id, code, staff);
    const spend = (over: any = {}) =>
      prisma.$transaction((tx) =>
        svc.consumeGrant(tx as any, {
          token: g.consentToken,
          patientId,
          hospitalId,
          userId: staff.userId,
          ...over,
        }),
      );
    for (const over of [{ hospitalId: otherHospitalId }, { userId: 'someone-else' }]) {
      const e: any = await spend(over).catch((x) => x);
      expect(codeOf(e)).toBe('CONSENT_REQUIRED');
    }
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => spend()));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(row!.status).toBe('CONSUMED');
  });

  it('a registration that fails after the grant was spent rolls the grant back', async () => {
    const { id, code } = await fresh();
    const g = await svc.verify(hospitalId, id, code, staff);
    await expect(
      prisma.$transaction(async (tx) => {
        await svc.consumeGrant(tx as any, {
          token: g.consentToken,
          patientId,
          hospitalId,
          userId: staff.userId,
        });
        throw new Error('registration insert failed');
      }),
    ).rejects.toThrow('registration insert failed');
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(row!.status).toBe('GRANTED');
    await prisma.$transaction((tx) =>
      svc.consumeGrant(tx as any, { token: g.consentToken, patientId, hospitalId, userId: staff.userId }),
    );
  });

  it('parallel resends: only one gets through the cooldown', async () => {
    const { id } = await fresh();
    now += 61_000;
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => svc.request(hospitalId, patientId, staff)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const row = await prisma.patientLinkConsent.findUnique({ where: { id } });
    expect(row!.sendCount).toBe(2);
  });
});
