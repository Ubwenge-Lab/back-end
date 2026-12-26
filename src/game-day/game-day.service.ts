import { Injectable, Logger } from '@nestjs/common';
import { TrackJob } from '../system-admin/job-run';
import { GAME_DAY_JOB_NAME, GAME_DAY_PREFIX, MAX_BURST, MAX_SLOW_MS } from './game-day.config';

export function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export const clampSlowMs = (raw: unknown) => clampInt(raw, 0, MAX_SLOW_MS, 2000);
export const clampBurst = (raw: unknown) => clampInt(raw, 1, MAX_BURST, 10);

/** Nothing here reads or writes patient data. */
@Injectable()
export class GameDayService {
  private readonly logger = new Logger('GameDay');

  sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** The deliberate unexpected error. Plain Error (not an HttpException) so it counts as a real 5xx. */
  boom(): never {
    throw new Error(`${GAME_DAY_PREFIX} test error: deliberate server failure (training exercise, not a real incident)`);
  }

  writeLogLines(): void {
    this.logger.error(`${GAME_DAY_PREFIX} test error log line (training exercise, not a real incident)`);
    this.logger.warn(`${GAME_DAY_PREFIX} test warning log line (training exercise, not a real incident)`);
  }

  /** Records one FAILED run of a harmless named job in job_runs (rethrows, as a real job would). */
  @TrackJob(GAME_DAY_JOB_NAME)
  async failingJob(): Promise<void> {
    throw new Error(`${GAME_DAY_PREFIX} test job failure (training exercise)`);
  }

  /** Records one successful run, so the Platform health page goes back to green. */
  @TrackJob(GAME_DAY_JOB_NAME)
  async okJob(): Promise<void> {
    return;
  }
}
