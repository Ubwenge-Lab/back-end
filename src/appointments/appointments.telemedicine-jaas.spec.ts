import { generateKeyPairSync } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { AppointmentsService } from './appointments.service';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

function make(over: any = {}) {
  const appt = {
    id: 'a1',
    patientId: 'p1',
    doctorId: 'd1',
    hospitalId: 'H',
    type: 'ONLINE',
    status: 'SCHEDULED',
    reason: 'r',
    triageVitals: null,
    // stored as the Kigali wall clock labelled Z (default mode): real start + 2 h
    date: new Date(Date.now() + 5 * 60_000 + 2 * 3600_000),
    patient: { firstName: 'P', lastName: 'Q' },
    doctor: { user: { hospitalStaff: { firstName: 'D', lastName: 'R' } } },
    ...over,
  };
  const audit = { log: jest.fn() };
  const prisma: any = {
    appointment: { findUnique: async () => appt },
    hospital: {
      findFirst: async ({ where }: any) =>
        where.userId === 'admin-h' ? { id: 'H' } : { id: 'Z' },
    },
    patient: {
      findUnique: async ({ where }: any) => ({
        id: where.userId === 'pu' ? 'p1' : 'x',
      }),
    },
    doctor: {
      findUnique: async ({ where }: any) => ({
        id: where.userId === 'du' ? 'd1' : 'x',
      }),
    },
  };
  return {
    svc: new (AppointmentsService as any)(prisma, {}, {}, audit),
    audit,
  };
}

const ENV = [
  'VIDEO_PROVIDER',
  'JAAS_APP_ID',
  'JAAS_KEY_ID',
  'JAAS_PRIVATE_KEY',
];
const saved: any = {};
beforeEach(() => ENV.forEach((k) => (saved[k] = process.env[k])));
afterEach(() =>
  ENV.forEach((k) =>
    saved[k] === undefined
      ? delete process.env[k]
      : (process.env[k] = saved[k]),
  ),
);
const useJaas = () => {
  process.env.VIDEO_PROVIDER = 'jaas';
  process.env.JAAS_APP_ID = 'vpaas-magic-cookie-t';
  process.env.JAAS_KEY_ID = 'vpaas-magic-cookie-t/k';
  process.env.JAAS_PRIVATE_KEY = pem;
};
const codeOf = async (p: Promise<any>) =>
  p.then(
    () => null,
    (e) => e.getResponse(),
  );

describe('telemedicine room with jitsi-public (default)', () => {
  it('still returns the room outside the window, no token', async () => {
    const { svc, audit } = make({
      date: new Date('2020-01-01'),
      status: 'COMPLETED',
    });
    const r = await svc.getTelemedicineRoom('a1', 'pu', 'PATIENT');
    expect(r).toMatchObject({
      provider: 'jitsi-public',
      domain: 'meet.jit.si',
      jwt: null,
      role: 'participant',
      lobbyRequired: true,
      recordingAllowed: false,
    });
    expect(r.window.opensAt).toBeDefined();
    expect(audit.log).not.toHaveBeenCalled();
  });
});

describe('telemedicine room with jaas', () => {
  beforeEach(useJaas);
  it('issues a moderator token to the doctor and a participant token to the patient, and audits ids only', async () => {
    const { svc, audit } = make();
    const d = await svc.getTelemedicineRoom('a1', 'du', 'DOCTOR');
    const p = await svc.getTelemedicineRoom('a1', 'pu', 'PATIENT');
    expect(d).toMatchObject({
      provider: 'jaas',
      domain: '8x8.vc',
      role: 'moderator',
    });
    expect(p.role).toBe('participant');
    expect(d.jwt).toBeTruthy();
    expect(d.roomName.startsWith('vpaas-magic-cookie-t/')).toBe(true);
    const logged = JSON.stringify(audit.log.mock.calls);
    expect(audit.log.mock.calls[0][0]).toMatchObject({
      action: 'TELEMEDICINE_TOKEN_ISSUED',
      targetId: 'a1',
    });
    expect(logged).not.toContain(d.jwt);
    expect(logged).not.toContain(d.roomName.split('/')[1]);
  });
  it('refuses strangers (IDOR) and other hospitals admins', async () => {
    const { svc } = make();
    await expect(
      svc.getTelemedicineRoom('a1', 'stranger', 'PATIENT'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      svc.getTelemedicineRoom('a1', 'stranger', 'DOCTOR'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      svc.getTelemedicineRoom('a1', 'admin-other', 'HOSPITAL_ADMIN'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      svc.getTelemedicineRoom('a1', 'x', 'PHARMACIST'),
    ).rejects.toThrow(ForbiddenException);
  });
  it('is TELEMEDICINE_NOT_OPEN before the window with opensAt/closesAt', async () => {
    const { svc } = make({
      date: new Date(Date.now() + 3 * 3600_000 + 2 * 3600_000),
    });
    const e = await codeOf(svc.getTelemedicineRoom('a1', 'pu', 'PATIENT'));
    expect(e).toMatchObject({ statusCode: 403, code: 'TELEMEDICINE_NOT_OPEN' });
    expect(e.opensAt).toBeDefined();
    expect(e.closesAt).toBeDefined();
  });
  it('is TELEMEDICINE_CLOSED after the window', async () => {
    const { svc } = make({
      date: new Date(Date.now() - 3 * 3600_000 + 2 * 3600_000),
    });
    expect(
      await codeOf(svc.getTelemedicineRoom('a1', 'du', 'DOCTOR')),
    ).toMatchObject({ statusCode: 409, code: 'TELEMEDICINE_CLOSED' });
  });
  it.each(['CANCELLED', 'COMPLETED'])(
    'refuses %s appointments',
    async (status) => {
      const { svc, audit } = make({ status });
      expect(
        await codeOf(svc.getTelemedicineRoom('a1', 'pu', 'PATIENT')),
      ).toMatchObject({ code: 'TELEMEDICINE_CLOSED' });
      expect(audit.log).not.toHaveBeenCalled();
    },
  );
});
