// Boot-time environment validation. Collects EVERY problem and throws once.
// Messages name variables and rules only; they never contain secret values.

import { ONLINE_PAYMENT_REQUIRED_ENV } from '../payments/online-payments';

export type AppEnv = 'development' | 'test' | 'staging' | 'production';

const APP_ENVS: AppEnv[] = ['development', 'test', 'staging', 'production'];

type Env = Record<string, unknown>;

function str(env: Env, key: string): string {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** APP_ENV if set, otherwise derived from NODE_ENV. Returns null when APP_ENV is set but invalid. */
export function resolveAppEnv(env: Env = process.env): AppEnv | null {
  const explicit = str(env, 'APP_ENV').toLowerCase();
  if (explicit) {
    return (APP_ENVS as string[]).includes(explicit) ? (explicit as AppEnv) : null;
  }
  const nodeEnv = str(env, 'NODE_ENV').toLowerCase();
  if (nodeEnv === 'production') return 'production';
  if (nodeEnv === 'test') return 'test';
  return 'development';
}

export function isHardenedEnv(appEnv: AppEnv | null): boolean {
  return appEnv === 'staging' || appEnv === 'production';
}

const PLACEHOLDER_FRAGMENTS = [
  'changeme',
  'change-me',
  'change_me',
  'your-',
  'your_',
  'dummy',
  'ci-test',
  'placeholder',
  'replace-with',
  'replace_with',
  'example',
  'fallback',
];
const FILLER_WORDS = new Set([
  'secret', 'jwt', 'key', 'refresh', 'token', 'password', 'test', 'dev', 'local', 'my', 'app',
]);

export function looksLikePlaceholder(value: string): boolean {
  const v = value.toLowerCase();
  if (PLACEHOLDER_FRAGMENTS.some((p) => v.includes(p))) return true;
  // Only generic words, e.g. "secret", "jwt-secret", "my_refresh_token".
  const words = v.split(/[^a-z0-9]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => FILLER_WORDS.has(w));
}

function checkSecret(
  env: Env,
  key: string,
  minLen: number,
  hardened: boolean,
  problems: string[],
  alwaysRequired: boolean,
) {
  const v = str(env, key);
  if (!v) {
    if (alwaysRequired || hardened) problems.push(`${key} is required`);
    return;
  }
  if (!hardened) return;
  if (v.length < minLen) problems.push(`${key} must be at least ${minLen} characters`);
  if (looksLikePlaceholder(v)) problems.push(`${key} looks like a placeholder value; use a random secret`);
}

export function collectEnvProblems(env: Env): string[] {
  const problems: string[] = [];
  const explicit = str(env, 'APP_ENV');
  const appEnv = resolveAppEnv(env);
  if (appEnv === null) {
    problems.push(`APP_ENV must be one of ${APP_ENVS.join(', ')} (got "${explicit}")`);
  }
  const hardened = isHardenedEnv(appEnv);

  if (!str(env, 'DATABASE_URL')) problems.push('DATABASE_URL is required');
  checkSecret(env, 'JWT_SECRET', 32, hardened, problems, true);
  checkSecret(env, 'JWT_REFRESH_SECRET', 32, hardened, problems, true);
  if (hardened) {
    const a = str(env, 'JWT_SECRET');
    if (a && a === str(env, 'JWT_REFRESH_SECRET')) {
      problems.push('JWT_REFRESH_SECRET must differ from JWT_SECRET');
    }
    checkSecret(env, 'ENCRYPTION_KEY', 32, hardened, problems, false);
    checkSecret(env, 'WEBHOOK_SECRET', 16, hardened, problems, false);
    for (const n of ['MTN', 'HOSPITAL', 'MOCK', 'PHARMACY_FULFILLMENT']) {
      // Optional (the shared WEBHOOK_SECRET is the fallback); strength-checked when set.
      if (str(env, `WEBHOOK_SECRET_${n}`)) {
        checkSecret(env, `WEBHOOK_SECRET_${n}`, 16, hardened, problems, false);
      }
    }
  }

  // OTP_DEV_LOG writes one-time codes to the logs. It must be impossible in shared environments.
  if (hardened && str(env, 'OTP_DEV_LOG').toLowerCase() === 'true') {
    problems.push('OTP_DEV_LOG must not be enabled in staging or production (it would write one-time codes to the logs)');
  }

  // The game-day test routes deliberately raise errors. Staging is where they are meant to run; production never.
  if (appEnv === 'production' && str(env, 'GAME_DAY_ENABLED').toLowerCase() === 'true') {
    problems.push('GAME_DAY_ENABLED must not be enabled in production (it exposes deliberate test failures)');
  }

  // Scan storage (Cloudflare R2). Optional unless SCAN_STORAGE=r2 asks for it; when it is
  // not configured, scan uploads answer 503 (there is no database fallback).
  if (str(env, 'SCAN_STORAGE').toLowerCase() === 'r2') {
    if (!str(env, 'R2_ACCOUNT_ID') && !str(env, 'R2_ENDPOINT')) {
      problems.push('R2_ACCOUNT_ID is required when SCAN_STORAGE=r2');
    }
    for (const k of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) {
      if (!str(env, k)) problems.push(`${k} is required when SCAN_STORAGE=r2`);
    }
  }

  // REDIS_URL is optional: shared rate-limit counters when set, in-memory otherwise.
  const redisUrl = str(env, 'REDIS_URL');
  if (redisUrl && !/^rediss?:\/\//i.test(redisUrl)) {
    problems.push('REDIS_URL must start with redis:// or rediss://');
  }

  // Online payments are off unless ONLINE_PAYMENTS_ENABLED is true/1 (cash only). Turning them on in
  // production names the provider variables that are missing (the checks below validate their values).
  if (
    appEnv === 'production' &&
    ['true', '1'].includes(str(env, 'ONLINE_PAYMENTS_ENABLED').toLowerCase())
  ) {
    const missing = ONLINE_PAYMENT_REQUIRED_ENV.filter((k) => !str(env, k));
    if (missing.length > 0) {
      problems.push(`ONLINE_PAYMENTS_ENABLED=true in production requires ${missing.join(', ')}`);
    }
  }

  // Flutterwave variables are required (and validated) in production only when online payments are on.
  // Cash-only production (switch off) may omit them entirely.
  if (
    appEnv === 'production' &&
    ['true', '1'].includes(str(env, 'ONLINE_PAYMENTS_ENABLED').toLowerCase())
  ) {
    const secret = str(env, 'FLUTTERWAVE_SECRET_KEY');
    const pub = str(env, 'FLUTTERWAVE_PUBLIC_KEY');
    const enc = str(env, 'FLUTTERWAVE_ENCRYPTION_KEY');
    const mode = str(env, 'FLUTTERWAVE_TEST_MODE').toLowerCase();
    if (!secret) problems.push('FLUTTERWAVE_SECRET_KEY is required in production (no mock payments)');
    else if (looksLikePlaceholder(secret) || !secret.startsWith('FLWSECK')) {
      problems.push('FLUTTERWAVE_SECRET_KEY must be a real Flutterwave secret key (FLWSECK...), not a placeholder');
    }
    if (!pub) problems.push('FLUTTERWAVE_PUBLIC_KEY is required in production (no mock payments)');
    else if (looksLikePlaceholder(pub) || !pub.startsWith('FLWPUBK')) {
      problems.push('FLUTTERWAVE_PUBLIC_KEY must be a real Flutterwave public key (FLWPUBK...), not a placeholder');
    }
    if (!enc) problems.push('FLUTTERWAVE_ENCRYPTION_KEY is required in production');
    else if (looksLikePlaceholder(enc)) {
      problems.push('FLUTTERWAVE_ENCRYPTION_KEY looks like a placeholder value');
    }
    if (mode !== 'true' && mode !== 'false') {
      problems.push("FLUTTERWAVE_TEST_MODE must be explicitly set to 'true' or 'false' in production");
    } else if (mode === 'false' && (secret.includes('_TEST') || pub.includes('_TEST'))) {
      problems.push("FLUTTERWAVE_TEST_MODE is 'false' but the Flutterwave keys are test keys");
    } else if (mode === 'true' && secret && !secret.includes('_TEST')) {
      problems.push("FLUTTERWAVE_TEST_MODE is 'true' but FLUTTERWAVE_SECRET_KEY is not a test key");
    }
  }
  return problems;
}

/** Plug into ConfigModule.forRoot({ validate }). Returns the config with APP_ENV resolved. */
export function validateEnv(config: Env): Env {
  const problems = collectEnvProblems(config);
  if (problems.length > 0) {
    throw new Error(
      `Invalid environment configuration (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n` +
        problems.map((p) => `  - ${p}`).join('\n'),
    );
  }
  return { ...config, APP_ENV: resolveAppEnv(config) as AppEnv };
}
