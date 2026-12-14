import { JwtService } from '@nestjs/jwt';

const jwt = new JwtService({});

/** Lower-case emails; strip separators from phone numbers so formats collapse to one key. */
export function normaliseIdentifier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (!v || v.length > 254) return null;
  if (v.includes('@')) return v;
  const digits = v.replace(/[\s\-().]/g, '');
  return /^\+?\d{6,20}$/.test(digits) ? digits : v;
}

export function extractIdentifier(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  for (const k of ['email', 'phone', 'phoneNumber', 'identifier', 'username']) {
    const n = normaliseIdentifier(b[k]);
    if (n) return n;
  }
  return null;
}

const AUTH_PATH = /\/(auth|otp)\//i;

export function isCredentialRoute(path: string | undefined): boolean {
  return !!path && AUTH_PATH.test(path);
}

/** User id from a valid (signature + expiry checked) bearer token, else null. */
export function userIdFromRequest(req: {
  headers?: Record<string, unknown>;
}): string | null {
  const h = req.headers?.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return null;
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const p = jwt.verify<{ sub?: unknown }>(h.slice(7), { secret });
    return typeof p.sub === 'string' && p.sub ? p.sub : null;
  } catch {
    return null;
  }
}

/**
 * Tracker rules:
 *  - login / OTP / auth routes with an email or phone in the body: ip + identifier
 *    (one IP cannot lock out other accounts; an account is capped across IPs by the
 *    guard's separate account ceiling),
 *  - otherwise a valid JWT: the user id (carrier NAT friendly),
 *  - otherwise the IP.
 */
export function resolveTracker(req: {
  ip?: string;
  originalUrl?: string;
  url?: string;
  body?: unknown;
  headers?: Record<string, unknown>;
}): string {
  const ip = req.ip ?? 'unknown';
  if (isCredentialRoute(req.originalUrl ?? req.url)) {
    const id = extractIdentifier(req.body);
    if (id) return `cred:${ip}|${id}`;
  }
  const uid = userIdFromRequest(req);
  return uid ? `user:${uid}` : `ip:${ip}`;
}
