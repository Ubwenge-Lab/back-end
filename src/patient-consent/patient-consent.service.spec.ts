import { PatientsService } from '../patients/patients.service';
import { consentHarness } from './patient-consent.testing';
import {
  CONSENT_CODE_TTL_MS,
  CONSENT_GRANT_TTL_MS,
  CONSENT_MAX_ATTEMPTS,
  CONSENT_RESEND_COOLDOWN_MS,
  CONSENT_SENT_MESSAGE,
} from './patient-consent.constants';

const staff = { userId: 'staff-1', role: 'RECEPTIONIST', email: 's@example.test' };
const codeOf = (e: any) => e?.getResponse?.()?.code;

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect(codeOf(e)).toBe(code);
    return e as any;
  }
  throw new Error(`expected ${code}`);
}

describe('patient consent service', () => {
  it('request: stores only a keyed hash, answers generically, delivers to the patient only', async () => {
    const h = consentHarness();
    const out = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const code = h.lastCode();
    expect(code).toMatch(/^\d{6}$/);
    expect(out.message).toBe(CONSENT_SENT_MESSAGE);
    expect(JSON.stringify(out)).not.toContain(code);
    const row = h.delegate.rows[0];
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.codeHash).toBe(h.svc.hashCode(row.id, code));
    // delivery: persisted notification has no code; email gets it; socket push is transient
    expect(JSON.stringify((h.notifications.create as jest.Mock).mock.calls)).not.toContain(code);
    expect((h.notifications.create as jest.Mock).mock.calls[0][0].userId).toBe('pat-user');
    // structured hospital name so the app does not parse the message; message text is unchanged
    const notif = (h.notifications.create as jest.Mock).mock.calls[0][0];
    expect(notif.type).toBe('PATIENT_CONSENT_REQUEST');
    expect(Object.keys(notif.data)).toEqual(['hospitalName']);
    expect(typeof notif.data.hospitalName).toBe('string');
    expect(notif.message).toContain(notif.data.hospitalName);
    expect(notif.message).toMatch(/asked to add you as a patient/);
    expect(h.email.sendPatientConsentCode).toHaveBeenCalledWith(
      'patient@example.test',
      expect.objectContaining({ code }),
    );
    // audit has no code
    expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain(code);
    expect(h.audit.log.mock.calls[0][0].action).toBe('PATIENT_CONSENT_REQUESTED');
  });

  it('response is identical whether or not delivery works', async () => {
    const a = consentHarness({ emailConfigured: false });
    (a.notifications.pushTransient as jest.Mock).mockReturnValue(false);
    (a.notifications.create as jest.Mock).mockRejectedValue(new Error('x'));
    const out = await a.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    expect(Object.keys(out).sort()).toEqual(
      ['challengeId', 'expiresAt', 'maxAttempts', 'message', 'resendAvailableAt'],
    );
  });

  it('unknown patient is 404 with a stable code', async () => {
    const h = consentHarness();
    await expectCode(h.svc.request('h1', 'nope', staff), 'CONSENT_PATIENT_NOT_FOUND');
  });

  it('right code grants a token once; the code cannot be reused', async () => {
    const h = consentHarness();
    const { challengeId } = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const code = h.lastCode();
    const ok = await h.svc.verify('h1', challengeId, code, staff);
    expect(ok.consentToken.length).toBeGreaterThan(30);
    expect(new Date(ok.grantExpiresAt).getTime() - Date.parse('2026-12-28T10:00:00Z')).toBe(
      CONSENT_GRANT_TTL_MS,
    );
    const row = h.delegate.rows[0];
    expect(row.grantTokenHash).toBe(h.svc.hashGrant(ok.consentToken));
    expect(JSON.stringify(row)).not.toContain(ok.consentToken);
    await expectCode(h.svc.verify('h1', challengeId, code, staff), 'CONSENT_ALREADY_USED');
    expect(h.audit.log.mock.calls.map((c: any) => c[0].action)).toContain('PATIENT_CONSENT_GRANTED');
  });

  it('wrong code counts attempts, locks at the cap, and then even the right code fails', async () => {
    const h = consentHarness();
    const { challengeId } = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const code = h.lastCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 1; i < CONSENT_MAX_ATTEMPTS; i++) {
      const e = await expectCode(h.svc.verify('h1', challengeId, wrong, staff), 'CONSENT_CODE_INVALID');
      expect(e.getResponse().attemptsRemaining).toBe(CONSENT_MAX_ATTEMPTS - i);
    }
    await expectCode(h.svc.verify('h1', challengeId, wrong, staff), 'CONSENT_LOCKED');
    await expectCode(h.svc.verify('h1', challengeId, code, staff), 'CONSENT_LOCKED');
    const failures = h.audit.log.mock.calls.filter((c: any) => c[0].action === 'PATIENT_CONSENT_FAILED');
    expect(failures).toHaveLength(CONSENT_MAX_ATTEMPTS);
    expect(JSON.stringify(failures)).not.toContain(wrong === '000000' ? '"000000"' : '"111111"');
  });

  it('expired code is refused with 410', async () => {
    const h = consentHarness();
    const { challengeId } = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const code = h.lastCode();
    h.advance(CONSENT_CODE_TTL_MS + 1000);
    const e = await expectCode(h.svc.verify('h1', challengeId, code, staff), 'CONSENT_EXPIRED');
    expect(e.getStatus()).toBe(410);
  });

  it('only the requesting staff user at the same hospital can verify', async () => {
    const h = consentHarness();
    const { challengeId } = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const code = h.lastCode();
    await expectCode(
      h.svc.verify('h1', challengeId, code, { ...staff, userId: 'other' }),
      'CONSENT_NOT_FOUND',
    );
    await expectCode(h.svc.verify('h2', challengeId, code, staff), 'CONSENT_NOT_FOUND');
  });

  it('resend: cooldown, then a new code replaces the old one, then the send cap', async () => {
    const h = consentHarness();
    const first = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    const oldCode = h.lastCode();
    const e = await expectCode(h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff), 'CONSENT_RESEND_COOLDOWN');
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().retryAfterSeconds).toBeGreaterThan(0);
    h.advance(CONSENT_RESEND_COOLDOWN_MS + 1);
    const second = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    expect(second.challengeId).toBe(first.challengeId);
    expect(h.delegate.rows).toHaveLength(1);
    const newCode = h.lastCode();
    if (newCode !== oldCode) {
      await expectCode(h.svc.verify('h1', first.challengeId, oldCode, staff), 'CONSENT_CODE_INVALID');
    }
    h.advance(CONSENT_RESEND_COOLDOWN_MS + 1);
    await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
    h.advance(CONSENT_RESEND_COOLDOWN_MS + 1);
    await expectCode(h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff), 'CONSENT_SEND_LIMIT');
  });

  it('rate limits: per patient+hospital, then per patient across hospitals', async () => {
    const h = consentHarness();
    // three expired/locked challenges for the same pair inside an hour
    for (let i = 0; i < 3; i++) {
      await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: `s${i}` });
    }
    await expectCode(h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: 's9' }), 'CONSENT_RATE_LIMITED');
    await h.svc.request('h2', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: 's4' });
    await h.svc.request('h3', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: 's5' });
    await expectCode(h.svc.request('h4', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: 's6' }), 'CONSENT_RATE_LIMITED');
    expect(h.audit.log.mock.calls.some((c: any) => c[0].metadata?.reason === 'HOSPITAL_PATIENT_RATE_LIMIT')).toBe(true);
    // the window slides
    h.advance(60 * 60 * 1000 + 1);
    await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', { ...staff, userId: 's7' });
  });

  describe('consumeGrant', () => {
    async function granted() {
      const h = consentHarness();
      const { challengeId } = await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
      const { consentToken } = await h.svc.verify('h1', challengeId, h.lastCode(), staff);
      return { h, consentToken };
    }
    const p = (token: any, over: any = {}) => ({
      token,
      patientId: '00000000-0000-4000-8000-0000000000a1',
      hospitalId: 'h1',
      userId: 'staff-1',
      ...over,
    });

    it('works once, then CONSENT_REQUIRED', async () => {
      const { h, consentToken } = await granted();
      await h.svc.consumeGrant(h.prisma, p(consentToken));
      await expectCode(h.svc.consumeGrant(h.prisma, p(consentToken)), 'CONSENT_REQUIRED');
    });
    it('is bound to patient, hospital and staff user', async () => {
      const { h, consentToken } = await granted();
      for (const over of [{ patientId: 'pat-2' }, { hospitalId: 'h2' }, { userId: 'other' }]) {
        await expectCode(h.svc.consumeGrant(h.prisma, p(consentToken, over)), 'CONSENT_REQUIRED');
      }
      await h.svc.consumeGrant(h.prisma, p(consentToken));
    });
    it('missing, garbage and expired tokens are refused', async () => {
      const { h, consentToken } = await granted();
      await expectCode(h.svc.consumeGrant(h.prisma, p(undefined)), 'CONSENT_REQUIRED');
      await expectCode(h.svc.consumeGrant(h.prisma, p('x'.repeat(40))), 'CONSENT_REQUIRED');
      h.advance(CONSENT_GRANT_TTL_MS + 1000);
      await expectCode(h.svc.consumeGrant(h.prisma, p(consentToken)), 'CONSENT_REQUIRED');
    });
    it('a PENDING (unverified) challenge never works as a grant', async () => {
      const h = consentHarness();
      await h.svc.request('h1', '00000000-0000-4000-8000-0000000000a1', staff);
      await expectCode(h.svc.consumeGrant(h.prisma, p(h.lastCode())), 'CONSENT_REQUIRED');
    });
  });
});

describe('patient linked hospitals (read only)', () => {
  it('returns the caller own registrations with directory fields only', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { registeredAt: new Date(0), hospital: { id: 'h1', name: 'CHUK', address: 'Kigali' } },
    ]);
    const svc: any = Object.create(PatientsService.prototype);
    svc.prisma = { hospitalPatientRegistration: { findMany } };
    svc.findByUserId = jest.fn().mockResolvedValue({ id: 'p1' });
    const out = await svc.getLinkedHospitals('u1');
    expect(findMany.mock.calls[0][0].where).toEqual({ patientId: 'p1' });
    expect(out).toEqual([
      { hospitalId: 'h1', name: 'CHUK', address: 'Kigali', registeredAt: new Date(0) },
    ]);
  });
});
