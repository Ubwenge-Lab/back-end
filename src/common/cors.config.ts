import { isWebOrigin } from '../auth/refresh-cookie';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

/**
 * Seconds a browser may cache the CORS preflight answer (Access-Control-Max-Age).
 * 600 (10 min) is accepted by every browser (Firefox caps at 24 h, Chromium at
 * 2 h, older Chromium/Safari at 10 min / 5 s), so the value is honoured as-is.
 * Without it browsers re-send an OPTIONS before nearly every API call.
 */
export const CORS_MAX_AGE_SECONDS = 600;

/** Origins allowed for HTTP and for the sockets: FRONTEND_URL (comma separated) plus the fixed ones. */
export function allowedOriginList(frontendUrl?: string): (string | RegExp)[] {
  const allowedOrigins = frontendUrl
    ? frontendUrl
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : [];
  return [
    ...allowedOrigins, // pulls from Render env variable
    'http://localhost:3000',
    /^https:\/\/.*\.vercel\.app$/,
  ];
}

/**
 * Browser origin check shared by HTTP CORS and the socket gateways. A request
 * without an Origin header (the mobile app, server to server) is not a browser
 * cross-origin request, so CORS does not apply to it; authentication still does.
 */
export function isOriginAllowed(
  origin: string | undefined | null,
  frontendUrl: string | undefined = process.env.FRONTEND_URL,
): boolean {
  if (!origin) return true;
  return allowedOriginList(frontendUrl).some((o) =>
    typeof o === 'string' ? o === origin : o.test(origin),
  );
}

/** CORS options for socket.io gateways; the env is read on every handshake. */
export function socketCorsOptions(): CorsOptions {
  return {
    origin: (origin, cb) => cb(null, isOriginAllowed(origin)),
    credentials: true,
  };
}

export function buildCorsOptions(frontendUrl?: string): CorsOptions {
  return {
    origin: allowedOriginList(frontendUrl),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-request-id',
      'ngrok-skip-browser-warning',
      // Marks a cookie-authenticated refresh from the web app (CSRF defence).
      'x-evuze-client',
    ],
    // X-Total-Count / X-Next-Cursor: paging headers of bounded list routes
    // (/orders/my-orders, /orders/pharmacy-orders, /prescriptions/branch,
    // /notifications, opt-in /medications/pharmacy/my-medications); browsers
    // hide them unless exposed.
    exposedHeaders: ['x-request-id', 'X-Total-Count', 'X-Next-Cursor'],
    maxAge: CORS_MAX_AGE_SECONDS,
  };
}

/**
 * Per-request CORS options for the HTTP API. Same origin allow-list as
 * `buildCorsOptions`, but `Access-Control-Allow-Credentials` is sent only to
 * the exact web origins that may use the refresh cookie (see auth/refresh-cookie.ts);
 * every other allowed origin gets CORS without credentials.
 */
export function buildCorsDelegate(frontendUrl?: string) {
  const base = buildCorsOptions(frontendUrl);
  const env = { ...process.env, FRONTEND_URL: frontendUrl } as NodeJS.ProcessEnv;
  return (
    req: { headers: Record<string, string | string[] | undefined> },
    cb: (err: Error | null, options?: CorsOptions) => void,
  ) => {
    const origin = req.headers?.origin;
    const credentials = typeof origin === 'string' && isWebOrigin(origin, env);
    cb(null, { ...base, credentials });
  };
}
