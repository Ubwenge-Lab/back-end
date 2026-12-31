import { escapeHtml, sanitizeErrorText, sanitizeStack } from './error-text';

describe('error text for audit rows, chat alerts and admin e-mail', () => {
  it('escapes HTML', () => {
    expect(escapeHtml(`<img src=x onerror="a()">&'`)).toBe(
      '&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;',
    );
    expect(escapeHtml(undefined)).toBe('');
  });

  it('cuts the argument values out of a Prisma error', () => {
    const msg =
      '\nInvalid `prisma.user.findFirst()` invocation:\n\n{\n  where: {\n    email: "jane.doe@example.org",\n    phone: "0788123456"\n  }\n}\n\nUnique constraint failed on the fields: (`email`)';
    const out = sanitizeErrorText(msg);
    expect(out).not.toContain('jane.doe');
    expect(out).not.toContain('0788123456');
    expect(out).toContain('Database call failed');
    expect(out).toContain('Unique constraint failed');
  });

  it('drops the SQL and values of a raw query failure', () => {
    const msg =
      "Raw query failed. Code: `42703`. Message: `column \"x\" does not exist` SELECT * FROM users WHERE email = 'a@b.co' AND nid = '1199080012345678'";
    const out = sanitizeErrorText(msg);
    expect(out).toContain('42703');
    expect(out).not.toMatch(/SELECT|a@b\.co|1199080012345678/);
  });

  it('masks emails, long numbers and tokens in free text, keeps short numbers', () => {
    const out = sanitizeErrorText(
      'failed for bob@clinic.rw phone +250 788 123 456 id 1199080012345678 line 42 Bearer abc.def.ghi',
    );
    expect(out).not.toMatch(/bob@clinic|788 123|1199080012345678|abc\.def/);
    expect(out).toContain('line 42');
  });

  it('is capped, and stacks lose home paths', () => {
    expect(sanitizeErrorText('x'.repeat(5000)).length).toBeLessThanOrEqual(501);
    const stack = sanitizeStack(
      'Error: boom\n    at f (/home/robert/app/src/a.ts:1:2)',
    );
    expect(stack).not.toContain('/home/robert');
  });
});
