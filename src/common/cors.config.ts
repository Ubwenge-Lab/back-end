import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

/**
 * Seconds a browser may cache the CORS preflight answer (Access-Control-Max-Age).
 * 600 (10 min) is accepted by every browser (Firefox caps at 24 h, Chromium at
 * 2 h, older Chromium/Safari at 10 min / 5 s), so the value is honoured as-is.
 * Without it browsers re-send an OPTIONS before nearly every API call.
 */
export const CORS_MAX_AGE_SECONDS = 600;

export function buildCorsOptions(frontendUrl?: string): CorsOptions {
  const allowedOrigins = frontendUrl ? frontendUrl.split(',') : [];
  return {
    origin: [
      ...allowedOrigins, // pulls from Render env variable
      'http://localhost:3000',
      /^https:\/\/.*\.vercel\.app$/,
    ],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-request-id',
      'ngrok-skip-browser-warning',
    ],
    // X-Total-Count / X-Next-Cursor: paging headers of bounded list routes
    // (/orders/my-orders, /orders/pharmacy-orders, /prescriptions/branch,
    // /notifications, opt-in /medications/pharmacy/my-medications); browsers
    // hide them unless exposed.
    exposedHeaders: ['x-request-id', 'X-Total-Count', 'X-Next-Cursor'],
    maxAge: CORS_MAX_AGE_SECONDS,
  };
}
