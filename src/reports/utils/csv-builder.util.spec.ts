import { buildCsv, escapeField, neutraliseFormula } from './csv-builder.util';

describe('csv-builder', () => {
  it.each(['=1+1', '+250788', '-2+3', '@SUM(A1)', '\tx', '\rx'])(
    'neutralises text starting with a formula character (%j)',
    (v) => {
      expect(neutraliseFormula(v)).toBe(`'${v}`);
    },
  );

  it('leaves ordinary text, unicode and empty strings alone', () => {
    expect(escapeField('Ubuntu')).toBe('Ubuntu');
    expect(escapeField('Nzeyimana Ésperance 你好')).toBe(
      'Nzeyimana Ésperance 你好',
    );
    expect(escapeField('')).toBe('');
    expect(escapeField(null)).toBe('');
    expect(escapeField(undefined)).toBe('');
  });

  it('keeps numeric types untouched, including negative numbers', () => {
    expect(escapeField(-12.5)).toBe('-12.5');
    expect(escapeField(0)).toBe('0');
    expect(escapeField(BigInt(-3))).toBe('-3');
  });

  it('treats numeric-looking STRINGS as text', () => {
    expect(escapeField('-5')).toBe("'-5");
  });

  it('quotes per RFC 4180 and doubles embedded quotes', () => {
    expect(escapeField('a,b')).toBe('"a,b"');
    expect(escapeField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeField('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeField('line1\rline2')).toBe('"line1\rline2"');
  });

  it('combines neutralisation with quoting', () => {
    expect(escapeField('=HYPERLINK("http://x","y")')).toBe(
      '"\'=HYPERLINK(""http://x"",""y"")"',
    );
    expect(escapeField('\t=1,2')).toBe('"\'\t=1,2"');
  });

  it('writes Dates as ISO and booleans as words', () => {
    expect(escapeField(new Date('2026-01-02T03:04:05Z'))).toBe(
      '2026-01-02T03:04:05.000Z',
    );
    expect(escapeField(new Date('x'))).toBe('');
    expect(escapeField(true)).toBe('true');
  });

  it('JSON-encodes objects and neutralises nothing harmful there', () => {
    expect(escapeField({ a: '=1' })).toBe('"{""a"":""=1""}"');
  });

  it('builds a BOM-prefixed CRLF document with neutralised headers and cells', () => {
    const csv = buildCsv(
      [
        { header: '=bad', key: 'a' },
        { header: 'Amount', key: 'n.v' },
      ],
      [{ a: '@x', n: { v: -4 } }],
    );
    expect(csv).toBe("\uFEFF'=bad,Amount\r\n'@x,-4\r\n");
  });
});
