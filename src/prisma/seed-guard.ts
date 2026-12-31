/**
 * Guard for the demo seed / restore scripts. They create accounts with the public demo
 * password, so they must never run against a production database by accident.
 */

const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'host.docker.internal',
]);

/** Host of a postgres URL, or null when it cannot be parsed. */
export function databaseHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A host looks remote/production-like unless it is loopback or a bare docker-compose
 * service name (no dots), e.g. `postgres`. Cloud hosts (neon, supabase, rds...) are dotted.
 */
export function isProductionLikeHost(host: string | null): boolean {
  if (!host) return false;
  if (LOCAL_HOSTS.has(host)) return false;
  return host.includes('.');
}

/** Returns the reason the seed must not run, or null when it may run. */
export function seedRefusalReason(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if ((env.ALLOW_SEED_IN_PRODUCTION || '').trim().toLowerCase() === 'true') {
    return null;
  }
  if ((env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    return 'NODE_ENV=production';
  }
  if ((env.APP_ENV || '').trim().toLowerCase() === 'production') {
    return 'APP_ENV=production';
  }
  const host = databaseHost(env.DATABASE_URL);
  if (isProductionLikeHost(host)) {
    return `DATABASE_URL points at a remote host (${host})`;
  }
  return null;
}

/** Throws when the seed must not run. Set ALLOW_SEED_IN_PRODUCTION=true to override. */
export function assertSeedAllowed(env: NodeJS.ProcessEnv = process.env): void {
  const reason = seedRefusalReason(env);
  if (reason) {
    throw new Error(
      `Refusing to run the seed: ${reason}. It creates demo accounts with a public password. ` +
        'Set ALLOW_SEED_IN_PRODUCTION=true only if you really mean it.',
    );
  }
}
