import { createHmac } from 'crypto';

const HASH_PREFIX = 'h_';

/**
 * Stable, non-reversible pseudonym for a user id (never email/phone/name). Keyed so the
 * hash cannot be recomputed from a guessed id without the key. Set SENTRY_USER_HASH_KEY
 * to rotate; the fallback keeps hashes stable per deployment.
 */
export function hashUserId(id: string, env: Record<string, string | undefined> = process.env): string {
  if (id.startsWith(HASH_PREFIX)) return id;
  const key = env.SENTRY_USER_HASH_KEY?.trim() || 'evuze-sentry-user';
  return HASH_PREFIX + createHmac('sha256', key).update(id).digest('hex').slice(0, 16);
}
