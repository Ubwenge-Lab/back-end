import 'reflect-metadata';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator';

/**
 * Inventory of every route a caller can reach WITHOUT a login (no JWT guard on the class or the
 * handler, or @Public()). Adding a public route must update this list AND docs/SECURITY-NOTES.md,
 * which forces a review of what the route returns.
 */
const EXPECTED_PUBLIC = [
  'GET /',
  'GET /auth/crash',
  'GET /availability/public',
  'GET /doctors/:id/slots',
  'GET /health/live',
  'GET /health/ready',
  'GET /insurance/providers',
  'GET /leave/types',
  'GET /medications/:id',
  'GET /medications/registry/search',
  'GET /medications/search',
  'GET /medications/suggest',
  'GET /pharmacies',
  'GET /pharmacies/locations/public',
  'GET /support/tickets/settings',
  'POST /auth/forgot-password',
  'POST /auth/hospital-staff/activate',
  'POST /auth/login',
  'POST /auth/otp/request',
  'POST /auth/otp/resend',
  'POST /auth/otp/verify',
  'POST /auth/register/hospital',
  'POST /auth/register/patient',
  'POST /auth/register/pharmacy',
  'POST /auth/resend-verification',
  'POST /auth/reset-password',
  'POST /auth/verify-email',
  'POST /payments/webhook/hospital',
  'POST /payments/webhook/mock-callback',
  'POST /payments/webhook/mtn',
  'POST /prescriptions/webhook/external-fulfillment',
  'POST /support/tickets',
].sort();

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
// Nest RequestMethod enum: GET=0, POST=1, PUT=2, DELETE=3, PATCH=4
const norm = (...p: string[]) =>
  '/' + p.join('/').split('/').filter(Boolean).join('/');

function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return controllerFiles(p);
    return f.endsWith('.controller.ts') ? [p] : [];
  });
}

const hasJwtGuard = (guards: any[] | undefined) =>
  (guards ?? []).some((g) => /^(?!Optional).*Jwt/i.test(g?.name ?? ''));

describe('public (unauthenticated) route inventory', () => {
  it('matches the reviewed list', () => {
    const found: string[] = [];
    for (const file of controllerFiles(join(__dirname, '../..'))) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(file);
      for (const cls of Object.values(mod) as any[]) {
        if (typeof cls !== 'function') continue;
        const base = Reflect.getMetadata('path', cls);
        if (base === undefined) continue;
        const classGuarded = hasJwtGuard(
          Reflect.getMetadata('__guards__', cls),
        );
        const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, cls) === true;
        for (const name of Object.getOwnPropertyNames(cls.prototype)) {
          const fn = cls.prototype[name];
          if (typeof fn !== 'function') continue;
          const method = Reflect.getMetadata('method', fn);
          if (method === undefined) continue;
          const guarded =
            classGuarded || hasJwtGuard(Reflect.getMetadata('__guards__', fn));
          const pub =
            classPublic || Reflect.getMetadata(IS_PUBLIC_KEY, fn) === true;
          if (!guarded || pub) {
            const path = norm(
              String(base),
              String(Reflect.getMetadata('path', fn)),
            );
            found.push(`${METHODS[method]} ${path}`);
          }
        }
      }
    }
    expect([...new Set(found)].sort()).toEqual(EXPECTED_PUBLIC);
  });
});
