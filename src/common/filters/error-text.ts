import { redactString } from '../../observability/redact';

/** Escape text for use inside HTML (element content or a quoted attribute). */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Error text that is safe to store in the audit table, post to a chat channel
 * or put in an email: no query arguments, SQL text, e-mail addresses, long
 * numbers (phone, national id) or tokens. The unredacted text only goes to the
 * server log. Prisma errors embed the failing call with its argument values
 * and raw queries embed the SQL, so those parts are cut, not masked.
 */
export function sanitizeErrorText(text: unknown, maxLength = 500): string {
  let s = String(text ?? '');

  // Prisma: "Invalid `prisma.x.y()` invocation:\n\n{ ...args... }\n\n<reason>"
  const inv = s.search(/Invalid `prisma\.[^`]*` invocation/);
  if (inv !== -1) {
    const after = s.slice(inv);
    const lines = after
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const reason = lines
      .slice(1)
      .reverse()
      .find((l) => /^[A-Z]/.test(l) && !/^[{}\][]/.test(l));
    s = `${s.slice(0, inv)}Database call failed${reason ? `: ${reason}` : ''}`;
  }
  // Raw SQL failures: keep the driver code, drop the query and values.
  s = s.replace(
    /(Raw query failed\.\s*Code:\s*`[^`]*`)[\s\S]*/i,
    '$1 (query omitted)',
  );
  s = s.replace(
    /\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|WITH)\b[\s\S]{0,2000}?(?=\n\s*at |\n\n|$)/gi,
    '[SQL omitted]',
  );

  s = redactString(s)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (m) =>
      m.replace(/\D/g, '').length >= 7 ? '[number]' : m,
    );

  return s.length > maxLength ? `${s.slice(0, maxLength)}…` : s;
}

/** A stack trace for developers: sanitised, capped, and without absolute home paths. */
export function sanitizeStack(stack: unknown, maxLength = 2000): string {
  return sanitizeErrorText(stack, maxLength).replace(
    /\/(?:home|Users|mnt\/[a-z])\/[^/\s)]+\//g,
    '/',
  );
}
