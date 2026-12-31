import { appointmentTimeMode, AppointmentTimeMode } from './kigali';
import { normaliseState } from './redate-state';

interface Queryable {
  $queryRaw: (...args: any[]) => Promise<any>;
}

export interface TimeModeCheck {
  /** APPOINTMENT_TIME_MODE of this process. */
  envMode: AppointmentTimeMode;
  /** The data state recorded by scripts/redate-appointments.ts (no marker row = WALL_AS_UTC). */
  dataMode: AppointmentTimeMode;
  markerPresent: boolean;
  match: boolean;
}

/**
 * Compares the mode this process runs in with the data state in `appointment_time_state`.
 * Returns null when the marker table cannot be read (older database, no permission): callers then
 * behave as before and do not block anything.
 */
export async function checkTimeMode(
  prisma: Queryable,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TimeModeCheck | null> {
  try {
    const t = await prisma.$queryRaw`
      SELECT to_regclass('public.appointment_time_state') IS NOT NULL AS ok`;
    if (!t?.[0]?.ok) return null;
    const rows = await prisma.$queryRaw`
      SELECT "mode" FROM appointment_time_state WHERE "id" = 1`;
    const dataMode = normaliseState(rows?.[0]?.mode);
    const envMode = appointmentTimeMode(env);
    return {
      envMode,
      dataMode,
      markerPresent: rows?.length > 0,
      match: envMode === dataMode,
    };
  } catch {
    return null;
  }
}

/** `APPOINTMENT_TIME_GUARD=off` lets the reminder job run even when the mode and the data disagree. */
export function timeGuardEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.APPOINTMENT_TIME_GUARD?.trim().toLowerCase() !== 'off';
}
