// Rate-limit settings. Defaults are the values that were hard-coded before.
function num(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export const throttleDefaults = () => ({
  ttl: num('THROTTLE_TTL_MS', 60000),
  limit: num('THROTTLE_LIMIT', 100),
});

/** Lazy resolvers for @Throttle(): read the env at request time, not at import time. */
export const authLimit = () => num('THROTTLE_AUTH_LIMIT', 5);
export const otpLimit = () => num('THROTTLE_OTP_LIMIT', 3);
/** Ceiling for one account (email/phone) across ALL IPs on login/OTP routes. */
export const accountLimit = () => num('THROTTLE_ACCOUNT_LIMIT', 15);
/** Guest medicine search (no login): per IP per minute. */
export const publicSearchLimit = () => num('THROTTLE_PUBLIC_SEARCH_LIMIT', 30);

/** Public doctor slot lookup (no login): per IP per minute. */
export const publicSlotsLimit = () => num('THROTTLE_PUBLIC_SLOTS_LIMIT', 60);
