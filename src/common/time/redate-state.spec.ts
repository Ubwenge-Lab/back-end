import {
  expectedStates,
  modeMatches,
  normaliseState,
  parseDirection,
  refusal,
  shiftHours,
} from './redate-state';

describe('redate state rules', () => {
  it('defaults to the move towards TRUE_UTC and rejects unknown directions', () => {
    expect(parseDirection(undefined)).toBe('to-true-utc');
    expect(parseDirection('to-wall-as-utc')).toBe('to-wall-as-utc');
    expect(() => parseDirection('sideways')).toThrow(/--direction/);
  });

  it('shifts -2 h to TRUE_UTC and +2 h back', () => {
    expect(shiftHours('to-true-utc')).toBe(-2);
    expect(shiftHours('to-wall-as-utc')).toBe(2);
    expect(expectedStates('to-true-utc')).toEqual({
      from: 'WALL_AS_UTC',
      to: 'TRUE_UTC',
    });
  });

  it('treats a missing marker as the legacy convention and rejects garbage', () => {
    expect(normaliseState(undefined)).toBe('WALL_AS_UTC');
    expect(normaliseState(null)).toBe('WALL_AS_UTC');
    expect(normaliseState('TRUE_UTC')).toBe('TRUE_UTC');
    expect(() => normaliseState('maybe')).toThrow(/Unknown data state/);
  });

  it('allows each move once and refuses the repeat or an early rollback', () => {
    expect(refusal('WALL_AS_UTC', 'to-true-utc')).toBeNull();
    expect(refusal('TRUE_UTC', 'to-true-utc')).toMatch(/already TRUE_UTC/);
    expect(refusal('TRUE_UTC', 'to-wall-as-utc')).toBeNull();
    expect(refusal('WALL_AS_UTC', 'to-wall-as-utc')).toMatch(
      /only possible after an apply/,
    );
  });

  it('compares the deployment mode with the data state', () => {
    expect(modeMatches('TRUE_UTC', 'TRUE_UTC')).toBe(true);
    expect(modeMatches('WALL_AS_UTC', 'TRUE_UTC')).toBe(false);
  });
});
