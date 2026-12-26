import {
  parseDays,
  parseSchedule,
  parseTimesPerDay,
} from './prescription-schedule';

describe('parseTimesPerDay', () => {
  it.each([
    ['daily', 1],
    ['Once daily', 1],
    ['once a day', 1],
    ['OD', 1],
    ['every day', 1],
    ['Twice a day', 2],
    ['twice daily', 2],
    ['BD', 2],
    ['bid', 2],
    ['2 times daily', 2],
    ['2x/day', 2],
    ['3 times daily', 3],
    ['3 times a day', 3],
    ['tds', 3],
    ['three times a day', 3],
    ['3 fois par jour', 3],
    ['4 times a day', 4],
    ['QID', 4],
    ['every 8 hours', 3],
    ['every 12 hours', 2],
    ['q6h', 4],
    ['deux fois par jour', 2],
  ])('%s -> %s', (text, n) => expect(parseTimesPerDay(text)).toBe(n));

  it.each([
    [null],
    [''],
    ['as needed'],
    ['PRN'],
    ['when required'],
    ['weekly'],
    ['1-2 times daily'],
    ['every 5 hours'],
    ['2 times daily or 3 times daily'],
    ['after meals'],
    ['with food'],
    ['7 times a day'],
    ['twice a week'],
    ['every other day'],
    ['morning and evening'],
    ['x'.repeat(200)],
  ])('%p -> null (unsure)', (text) =>
    expect(parseTimesPerDay(text as any)).toBeNull(),
  );
});

describe('parseDays', () => {
  it.each([
    ['7 days', 7],
    ['7 day', 7],
    ['for 5 days', 5],
    ['1 week', 7],
    ['2 weeks', 14],
    ['10d', 10],
    ['x7 days', 7],
    ['5 jours', 5],
    ['ten days', 10],
  ])('%s -> %s', (text, n) => expect(parseDays(text)).toBe(n));

  it.each([
    [null],
    [''],
    ['1 month'],
    ['until finished'],
    ['ongoing'],
    ['5-7 days'],
    ['a while'],
    ['1000 days'],
    ['0 days'],
  ])('%p -> null', (text) => expect(parseDays(text as any)).toBeNull());
});

describe('parseSchedule', () => {
  it('needs a clear frequency; days may stay null', () => {
    expect(parseSchedule('3 times daily', '7 days')).toEqual({
      timesPerDay: 3,
      days: 7,
    });
    expect(parseSchedule('twice a day', 'until better')).toEqual({
      timesPerDay: 2,
      days: null,
    });
    expect(parseSchedule('as needed', '7 days')).toBeNull();
    expect(parseSchedule(null, '7 days')).toBeNull();
  });
});
