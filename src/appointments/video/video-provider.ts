import { createHmac, createPrivateKey, sign } from 'crypto';
import { telemedicineRoomName } from '../telemedicine-room.util';
import { appointmentInstant } from '../../common/time/kigali';

export type VideoRole = 'moderator' | 'participant';

export interface VideoJoinParams {
  appointmentId: string;
  userId: string;
  displayName: string;
  role: VideoRole;
  /** Injectable clock (seconds are derived from it). */
  now?: Date;
}

export interface VideoJoinInfo {
  provider: 'jitsi-public' | 'jaas';
  domain: string;
  /** Room name as the client must pass it to the Jitsi IFrame API. */
  roomName: string;
  /** Full URL (without token) for clients that just open a page. */
  url: string;
  /** Signed join token, or null when the provider does not use tokens. */
  jwt: string | null;
  /** True when the provider needs the join window to be enforced server-side. */
  enforcesWindow: boolean;
}

export interface VideoProvider {
  readonly name: 'jitsi-public' | 'jaas';
  readonly enforcesWindow: boolean;
  join(params: VideoJoinParams): VideoJoinInfo;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

/** Today's behaviour: public meet.jit.si, HMAC room name, no token. */
export class JitsiPublicProvider implements VideoProvider {
  readonly name = 'jitsi-public' as const;
  readonly enforcesWindow = false;

  join(p: VideoJoinParams): VideoJoinInfo {
    const roomName = telemedicineRoomName(p.appointmentId);
    return {
      provider: this.name,
      domain: 'meet.jit.si',
      roomName,
      url: `https://meet.jit.si/${roomName}`,
      jwt: null,
      enforcesWindow: false,
    };
  }
}

export const JAAS_TOKEN_TTL_SECONDS = 15 * 60;

export interface JaasConfig {
  appId: string;
  keyId: string;
  /** PEM private key (PKCS#8 or PKCS#1), `\n`-escaped newlines already allowed. */
  privateKey: string;
}

/** Accept PEMs stored in env vars with literal "\n" sequences. */
export function normalizePem(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

/** 8x8 JaaS: RS256 JWT per https://developer.8x8.com/jaas/docs/api-keys-jwt */
export class JaasProvider implements VideoProvider {
  readonly name = 'jaas' as const;
  readonly enforcesWindow = true;

  constructor(private readonly cfg: JaasConfig) {}

  join(p: VideoJoinParams): VideoJoinInfo {
    const roomName = telemedicineRoomName(p.appointmentId);
    const nowSec = Math.floor((p.now ?? new Date()).getTime() / 1000);
    const header = { alg: 'RS256', kid: this.cfg.keyId, typ: 'JWT' };
    const payload = {
      aud: 'jitsi',
      iss: 'chat',
      sub: this.cfg.appId,
      room: roomName,
      iat: nowSec,
      nbf: nowSec - 10,
      exp: nowSec + JAAS_TOKEN_TTL_SECONDS,
      context: {
        user: {
          // hashed so the raw user id never reaches the video vendor
          id: createHmac('sha256', this.cfg.keyId)
            .update(p.userId)
            .digest('hex')
            .slice(0, 32),
          name: p.displayName,
          avatar: '',
          email: '',
          moderator: p.role === 'moderator' ? 'true' : 'false',
        },
        features: {
          recording: false,
          livestreaming: false,
          transcription: false,
          'outbound-call': false,
          'sip-outbound-call': false,
        },
      },
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(signingInput),
      createPrivateKey(normalizePem(this.cfg.privateKey)),
    );
    return {
      provider: this.name,
      domain: '8x8.vc',
      // JaaS rooms live under the app id
      roomName: `${this.cfg.appId}/${roomName}`,
      url: `https://8x8.vc/${this.cfg.appId}/${roomName}`,
      jwt: `${signingInput}.${b64url(signature)}`,
      enforcesWindow: true,
    };
  }
}

/**
 * Pick the provider from env. `jaas` without all three values falls back to
 * jitsi-public (never throws at request time).
 */
export function resolveVideoProvider(env: NodeJS.ProcessEnv = process.env): {
  provider: VideoProvider;
  requested: string;
  configured: boolean;
} {
  const requested = (env.VIDEO_PROVIDER ?? 'jitsi-public').trim().toLowerCase();
  if (requested === 'jaas') {
    const appId = env.JAAS_APP_ID?.trim();
    const keyId = env.JAAS_KEY_ID?.trim();
    const privateKey = env.JAAS_PRIVATE_KEY?.trim();
    if (appId && keyId && privateKey) {
      return {
        provider: new JaasProvider({ appId, keyId, privateKey }),
        requested,
        configured: true,
      };
    }
    return {
      provider: new JitsiPublicProvider(),
      requested,
      configured: false,
    };
  }
  return { provider: new JitsiPublicProvider(), requested, configured: true };
}

export interface TelemedicineWindow {
  opensAt: Date;
  closesAt: Date;
}

export function telemedicineWindow(
  scheduledAt: Date,
  env: NodeJS.ProcessEnv = process.env,
): TelemedicineWindow {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
  };
  const before = num(env.TELEMEDICINE_OPEN_BEFORE_MIN, 15);
  const after = num(env.TELEMEDICINE_CLOSE_AFTER_MIN, 90);
  return {
    opensAt: new Date(scheduledAt.getTime() - before * 60_000),
    closesAt: new Date(scheduledAt.getTime() + after * 60_000),
  };
}

/**
 * Additive: ONLINE appointments carry `telemedicine: { opensAt, closesAt }` (ISO strings), computed
 * with the same window (TELEMEDICINE_OPEN_BEFORE_MIN / TELEMEDICINE_CLOSE_AFTER_MIN) as the room
 * endpoint. Other appointment types are returned unchanged.
 */
export function withTelemedicineWindow<
  T extends { type?: unknown; date?: Date | string | null },
>(
  appointment: T,
  env: NodeJS.ProcessEnv = process.env,
): T | (T & { telemedicine: { opensAt: string; closesAt: string } }) {
  if (!appointment || appointment.type !== 'ONLINE' || !appointment.date)
    return appointment;
  const stored = new Date(appointment.date);
  if (Number.isNaN(stored.getTime())) return appointment;
  // The window is computed from the REAL start (Kigali schedule), not the stored label.
  const w = telemedicineWindow(appointmentInstant(stored, env), env);
  return {
    ...appointment,
    telemedicine: {
      opensAt: w.opensAt.toISOString(),
      closesAt: w.closesAt.toISOString(),
    },
  };
}
