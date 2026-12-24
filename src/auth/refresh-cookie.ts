import type { Request, Response } from 'express';

/**
 * Refresh-token cookie for the web app (additive: the JSON body still returns
 * the refresh token for the mobile app).
 *
 * Why the cookie is safe to accept although it is SameSite=None:
 *  - it is set only for, and read only from, a request whose Origin is one of
 *    the configured web origins (exact match, no wildcard);
 *  - a cookie-authenticated refresh must carry the custom header
 *    `X-Evuze-Client: web`, which a cross-site form post cannot add and a
 *    cross-site script cannot add without passing the CORS preflight, which
 *    only the web origins pass;
 *  - the cookie is HttpOnly (no script can read it), Secure, and scoped to
 *    /api/auth, so it is not sent with ordinary API calls;
 *  - a request that has an Authorization header (mobile) never uses the cookie.
 */
export const REFRESH_COOKIE = 'evuze_rt';
export const CLIENT_HEADER = 'x-evuze-client';
export const CLIENT_HEADER_VALUE = 'web';
export const COOKIE_PATH = '/api/auth';

/** Exact web origins that may use the cookie: WEB_COOKIE_ORIGINS, else FRONTEND_URL. */
export function webCookieOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.WEB_COOKIE_ORIGINS || env.FRONTEND_URL || '';
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(
      (o) =>
        /^https:\/\/[^*\s]+$/.test(o) || /^http:\/\/localhost(:\d+)?$/.test(o),
    );
}

export function isWebOrigin(
  origin: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !!origin && webCookieOrigins(env).includes(origin);
}

function header(req: Request, name: string): string | undefined {
  const v = req.headers?.[name];
  return typeof v === 'string' ? v : undefined;
}

/** Value of a cookie from the raw Cookie header (no cookie-parser in the app). */
export function readCookie(req: Request, name: string): string | undefined {
  const raw = header(req, 'cookie');
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * The refresh token of a refresh request: the Authorization bearer token when
 * there is one (mobile, unchanged), otherwise the cookie, but only when the
 * request passes the web origin and custom header checks.
 */
export function extractRefreshToken(req: Request): string | undefined {
  const auth = header(req, 'authorization');
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    return m ? m[1] : undefined;
  }
  return cookieRefreshToken(req);
}

export function cookieRefreshToken(req: Request): string | undefined {
  if (!isWebOrigin(header(req, 'origin'))) return undefined;
  if (header(req, CLIENT_HEADER) !== CLIENT_HEADER_VALUE) return undefined;
  return readCookie(req, REFRESH_COOKIE);
}

function baseAttrs() {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: COOKIE_PATH,
  };
}

/** Set the refresh cookie when the request comes from a web origin. */
export function setRefreshCookie(
  req: Request,
  res: Response,
  refreshToken: unknown,
): void {
  if (typeof refreshToken !== 'string' || !refreshToken) return;
  if (!isWebOrigin(header(req, 'origin'))) return;
  const exp = (() => {
    try {
      const payload = JSON.parse(
        Buffer.from(refreshToken.split('.')[1] ?? '', 'base64url').toString(),
      );
      return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
    } catch {
      return 0;
    }
  })();
  const maxAge = exp ? Math.max(0, exp - Date.now()) : 7 * 24 * 60 * 60 * 1000;
  res.cookie(REFRESH_COOKIE, refreshToken, { ...baseAttrs(), maxAge });
}

/** Clear the cookie (logout) for a web origin, or when the browser sent one. */
export function clearRefreshCookie(req: Request, res: Response): void {
  if (
    !isWebOrigin(header(req, 'origin')) &&
    readCookie(req, REFRESH_COOKIE) === undefined
  ) {
    return;
  }
  res.clearCookie(REFRESH_COOKIE, baseAttrs());
}
