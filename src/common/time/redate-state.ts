/**
 * Pure rules of the appointment re-date tool (scripts/redate-appointments.ts, docs/TIMEZONE-SWITCH.md).
 *
 * The data state lives in the one-row table `appointment_time_state` (id = 1). No row = the data is
 * still in the legacy convention (WALL_AS_UTC). A move is only allowed from the state it expects, so a
 * second apply in the same direction is refused, and a rollback is only possible after an apply.
 */
export type DataTimeMode = 'WALL_AS_UTC' | 'TRUE_UTC';
export type RedateDirection = 'to-true-utc' | 'to-wall-as-utc';

export const REDATE_SHIFT_HOURS = 2;

export function parseDirection(raw: string | undefined): RedateDirection {
  const v = raw ?? 'to-true-utc';
  if (v !== 'to-true-utc' && v !== 'to-wall-as-utc') {
    throw new Error('--direction must be to-true-utc or to-wall-as-utc');
  }
  return v;
}

/** Hours added to every stored date: -2 towards TRUE_UTC, +2 for the rollback. */
export function shiftHours(direction: RedateDirection): number {
  return direction === 'to-true-utc' ? -REDATE_SHIFT_HOURS : REDATE_SHIFT_HOURS;
}

/** The state the data must be in for this direction, and the state it will be in afterwards. */
export function expectedStates(direction: RedateDirection): {
  from: DataTimeMode;
  to: DataTimeMode;
} {
  return direction === 'to-true-utc'
    ? { from: 'WALL_AS_UTC', to: 'TRUE_UTC' }
    : { from: 'TRUE_UTC', to: 'WALL_AS_UTC' };
}

/** `null` (no marker row) means the legacy convention. */
export function normaliseState(
  stored: string | null | undefined,
): DataTimeMode {
  if (stored === 'TRUE_UTC') return 'TRUE_UTC';
  if (stored === 'WALL_AS_UTC' || stored == null) return 'WALL_AS_UTC';
  throw new Error(`Unknown data state in appointment_time_state: ${stored}`);
}

/** null when the move is allowed, otherwise the reason it is refused. */
export function refusal(
  current: DataTimeMode,
  direction: RedateDirection,
): string | null {
  const { from, to } = expectedStates(direction);
  if (current === from) return null;
  return direction === 'to-true-utc'
    ? `REFUSED: the data is already ${current} (marker says it was moved). Nothing to do; applying twice would shift every appointment another 2 hours.`
    : `REFUSED: the data is ${current}, so there is nothing to roll back to ${to}. Rolling back is only possible after an apply.`;
}

/** The mode a deployment must run in to match the data (used by the system-admin check). */
export function modeMatches(
  envMode: DataTimeMode,
  dataMode: DataTimeMode,
): boolean {
  return envMode === dataMode;
}
