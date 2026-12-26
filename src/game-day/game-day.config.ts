import { resolveAppEnv } from '../config/env.validation';

type Env = Record<string, unknown>;

/** True when the owner asked for the game-day test routes (GAME_DAY_ENABLED=true). */
export function gameDayRequested(env: Env = process.env): boolean {
  const v = env.GAME_DAY_ENABLED;
  return typeof v === 'string' && v.trim().toLowerCase() === 'true';
}

/**
 * The test routes exist only when requested AND the environment is not production.
 * An invalid or unknown APP_ENV counts as "not safe" (env validation refuses to boot then).
 */
export function gameDayEnabled(env: Env = process.env): boolean {
  if (!gameDayRequested(env)) return false;
  const appEnv = resolveAppEnv(env);
  return appEnv !== null && appEnv !== 'production';
}

export const GAME_DAY_PREFIX = 'GAMEDAY';
export const GAME_DAY_JOB_NAME = 'gameday-test-job';
export const MAX_SLOW_MS = 5000;
export const MAX_BURST = 30;
