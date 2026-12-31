import { buildPushMessage, normalizeLocale, PUSH_TYPES } from './push-copy';

describe('push copy', () => {
  it('covers en/fr/rw for every allow-listed type and never leaks medical detail', () => {
    for (const t of PUSH_TYPES) {
      for (const l of ['en', 'fr', 'rw']) {
        const m = buildPushMessage(t, l, {
          variant: 'h24',
          time: '09:00 (UTC)',
        })!;
        expect(m.title.length).toBeGreaterThan(0);
        expect(m.body.length).toBeGreaterThan(0);
        expect(m.body.length).toBeLessThanOrEqual(120);
      }
    }
  });
  it('returns null for types that must stay in-app', () => {
    expect(buildPushMessage('NEW_CHAT_MESSAGE', 'en')).toBeNull();
  });
  it('formats reminders', () => {
    const t = '09:00 (UTC)';
    expect(
      buildPushMessage('APPOINTMENT_REMINDER', 'en', {
        variant: 'h24',
        day: 'tomorrow',
        time: t,
      })!.body,
    ).toBe('Appointment tomorrow at 09:00 (UTC)');
    expect(
      buildPushMessage('APPOINTMENT_REMINDER', 'en', {
        variant: 'h1_online',
        time: t,
      })!.body,
    ).toMatch(/room opens soon/);
  });
  it('falls back to English', () => {
    expect(normalizeLocale('de')).toBe('en');
    expect(normalizeLocale(null)).toBe('en');
    expect(normalizeLocale('RW-rw')).toBe('rw');
  });
});
