import { generateKeyPairSync, verify } from 'crypto';
import {
  JaasProvider,
  JitsiPublicProvider,
  resolveVideoProvider,
  telemedicineWindow,
} from './video-provider';

// Throwaway key pair, generated at test time only (never committed).
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const decode = (jwt: string) => {
  const [h, p, s] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString()),
    ok: verify(
      'RSA-SHA256',
      Buffer.from(`${h}.${p}`),
      publicKey,
      Buffer.from(s, 'base64url'),
    ),
  };
};

const NOW = new Date('2026-12-28T09:00:00Z');
const jaas = new JaasProvider({
  appId: 'vpaas-magic-cookie-abc',
  keyId: 'vpaas-magic-cookie-abc/k1',
  privateKey: pem,
});
const base = {
  appointmentId: 'a1',
  userId: 'user-1',
  displayName: 'Dr. X',
  now: NOW,
};

describe('JaasProvider', () => {
  it('signs a verifiable RS256 token with the documented claims', () => {
    const j = jaas.join({ ...base, role: 'moderator' });
    const t = decode(j.jwt!);
    expect(t.ok).toBe(true);
    expect(t.header).toEqual({
      alg: 'RS256',
      kid: 'vpaas-magic-cookie-abc/k1',
      typ: 'JWT',
    });
    expect(t.payload).toMatchObject({
      aud: 'jitsi',
      iss: 'chat',
      sub: 'vpaas-magic-cookie-abc',
    });
    expect(t.payload.room).toMatch(/^EVUZE-/);
    expect(t.payload.context.features).toMatchObject({
      recording: false,
      livestreaming: false,
      transcription: false,
      'outbound-call': false,
    });
    expect(j.domain).toBe('8x8.vc');
    expect(j.roomName).toBe(`vpaas-magic-cookie-abc/${t.payload.room}`);
  });
  it('is short-lived (15 min) and not valid before nbf', () => {
    const t = decode(jaas.join({ ...base, role: 'participant' }).jwt!);
    const now = NOW.getTime() / 1000;
    expect(t.payload.exp).toBe(now + 900);
    expect(t.payload.nbf).toBeLessThanOrEqual(now);
  });
  it('maps moderator only for the doctor role and hashes the user id', () => {
    const m = decode(jaas.join({ ...base, role: 'moderator' }).jwt!).payload
      .context.user;
    const p = decode(jaas.join({ ...base, role: 'participant' }).jwt!).payload
      .context.user;
    expect(m.moderator).toBe('true');
    expect(p.moderator).toBe('false');
    expect(m.id).not.toContain('user-1');
    expect(m.id).toBe(p.id);
  });
  it('accepts a PEM with escaped newlines', () => {
    const esc = new JaasProvider({
      appId: 'x',
      keyId: 'x/k',
      privateKey: pem.replace(/\n/g, '\\n'),
    });
    expect(decode(esc.join({ ...base, role: 'participant' }).jwt!).ok).toBe(
      true,
    );
  });
});

describe('provider selection', () => {
  it('defaults to jitsi-public without token', () => {
    const r = resolveVideoProvider({});
    expect(r.provider).toBeInstanceOf(JitsiPublicProvider);
    const j = r.provider.join({ ...base, role: 'participant' });
    expect(j).toMatchObject({ domain: 'meet.jit.si', jwt: null });
  });
  it('jaas needs all three values, else falls back and reports unconfigured', () => {
    const r = resolveVideoProvider({
      VIDEO_PROVIDER: 'jaas',
      JAAS_APP_ID: 'a',
    });
    expect(r.provider.name).toBe('jitsi-public');
    expect(r.configured).toBe(false);
    const ok = resolveVideoProvider({
      VIDEO_PROVIDER: 'jaas',
      JAAS_APP_ID: 'a',
      JAAS_KEY_ID: 'a/k',
      JAAS_PRIVATE_KEY: pem,
    });
    expect(ok.provider.name).toBe('jaas');
  });
});

describe('telemedicineWindow', () => {
  it('opens 15 min before and closes 90 min after by default', () => {
    const w = telemedicineWindow(NOW, {});
    expect(w.opensAt.toISOString()).toBe('2026-12-28T08:45:00.000Z');
    expect(w.closesAt.toISOString()).toBe('2026-12-28T10:30:00.000Z');
  });
  it('is configurable by env', () => {
    const w = telemedicineWindow(NOW, {
      TELEMEDICINE_OPEN_BEFORE_MIN: '5',
      TELEMEDICINE_CLOSE_AFTER_MIN: '30',
    });
    expect(w.opensAt.toISOString()).toBe('2026-12-28T08:55:00.000Z');
    expect(w.closesAt.toISOString()).toBe('2026-12-28T09:30:00.000Z');
  });
});
