import { randomUUID } from 'crypto';
import { PatientConsentService } from './patient-consent.service';

type Row = Record<string, any>;

/** Minimal in-memory stand-in for the patientLinkConsent delegate (enough for the service). */
export function fakeConsentDelegate(rows: Row[] = []) {
  const match = (r: Row, w: Row = {}): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gt' in v) return r[k] > v.gt;
        if ('gte' in v) return r[k] >= v.gte;
        if ('lt' in v) return r[k] < v.lt;
      }
      if (v instanceof Date) return r[k] instanceof Date && r[k].getTime() === v.getTime();
      return r[k] === v;
    });
  const apply = (r: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && !(v instanceof Date) && 'increment' in v) r[k] += v.increment;
      else r[k] = v;
    }
  };
  return {
    rows,
    create: async ({ data }: any) => {
      const r = {
        id: randomUUID(),
        status: 'PENDING',
        attempts: 0,
        sendCount: 1,
        grantTokenHash: null,
        grantExpiresAt: null,
        createdAt: new Date(),
        ...data,
      };
      rows.push(r);
      return { ...r };
    },
    findFirst: async ({ where, orderBy }: any) => {
      const list = rows.filter((r) => match(r, where));
      if (orderBy?.createdAt === 'desc') list.sort((a, b) => b.createdAt - a.createdAt);
      return list[0] ? { ...list[0] } : null;
    },
    findUnique: async ({ where }: any) => {
      const r = rows.find((x) => x.id === where.id);
      return r ? { ...r } : null;
    },
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => apply(r, data));
      return { count: hit.length };
    },
    count: async ({ where }: any) => rows.filter((r) => match(r, where)).length,
  };
}

export function consentHarness(opts: { emailConfigured?: boolean } = {}) {
  const delegate = fakeConsentDelegate();
  const prisma: any = {
    patientLinkConsent: delegate,
    patient: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === '00000000-0000-4000-8000-0000000000a1' ? { id: '00000000-0000-4000-8000-0000000000a1', userId: 'pat-user' } : null,
      ),
    },
    hospital: {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, name: 'CHUK <b>Test</b>' })),
    },
    user: { findUnique: jest.fn(async () => ({ email: 'patient@example.test' })) },
  };
  const audit = { log: jest.fn(async (..._a: any[]) => undefined) };
  const notifications = {
    create: jest.fn(async (..._a: any[]) => ({})),
    pushTransient: jest.fn((..._a: any[]) => true),
  };
  const email = {
    sendPatientConsentCode: jest.fn(async (..._a: any[]) => opts.emailConfigured !== false),
  };
  const config = { get: (k: string) => (k === 'JWT_SECRET' ? 'k'.repeat(32) : undefined) };
  const svc = new PatientConsentService(
    prisma,
    audit as any,
    notifications as any,
    email as any,
    config as any,
  );
  let t = Date.parse('2026-12-28T10:00:00Z');
  svc.clock = () => new Date(t);
  return {
    svc,
    prisma,
    audit,
    notifications,
    email,
    delegate,
    advance: (ms: number) => {
      t += ms;
    },
    /** The code that was pushed to the patient in the last delivery. */
    lastCode: () => {
      const calls = (notifications.pushTransient as jest.Mock).mock.calls;
      return calls[calls.length - 1][2].code as string;
    },
  };
}
