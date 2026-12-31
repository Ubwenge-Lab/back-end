// src/reports/utils/csv-builder.util.ts
// Lightweight CSV builder — no external dependencies required.

export interface CsvColumn {
  /** Column header displayed in the CSV */
  header: string;
  /** Dot-notation key path to extract the value from each row object */
  key: string;
}

/** Characters that make a spreadsheet application treat a text cell as a formula. */
const FORMULA_LEAD = /^[=+\-@\t\r\n]/;

/**
 * Neutralise a TEXT cell so spreadsheet software never evaluates it:
 * a leading single quote makes the cell inert text.
 */
export function neutraliseFormula(text: string): string {
  return FORMULA_LEAD.test(text) ? `'${text}` : text;
}

/**
 * Quote a field per RFC 4180 (comma, double-quote, CR or LF force quoting;
 * embedded quotes are doubled).
 */
export function quoteField(str: string): string {
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Encode one CSV cell. Real numbers/bigints/booleans/Dates are machine-
 * generated and written as-is (so legitimate negative numbers survive);
 * every text value, including JSON-encoded objects, is formula-neutralised.
 */
export function escapeField(value: unknown): string {
  if (value === null || value === undefined) return '';

  if (typeof value === 'number' || typeof value === 'bigint') {
    return quoteField(String(value));
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) {
    return quoteField(Number.isNaN(value.getTime()) ? '' : value.toISOString());
  }
  const text =
    typeof value === 'object' ? JSON.stringify(value) : String(value);
  return quoteField(neutraliseFormula(text));
}

/**
 * Resolve a dot-notation key path against an object.
 * Example: resolve({ a: { b: 'x' } }, 'a.b') → 'x'
 */
function resolve(obj: Record<string, unknown>, keyPath: string): unknown {
  return keyPath.split('.').reduce((acc: unknown, part) => {
    if (acc && typeof acc === 'object') {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
}

/**
 * Build a CSV string from column definitions and row data.
 *
 * @param columns  Array of { header, key } column definitions.
 * @param rows     Array of data objects.
 * @returns        UTF-8 CSV string prefixed with BOM for Excel compatibility.
 */
export function buildCsv(
  columns: CsvColumn[],
  rows: Record<string, unknown>[],
): string {
  const BOM = '\uFEFF';

  const headerLine = columns.map((c) => escapeField(c.header)).join(',');

  const dataLines = rows.map((row) =>
    columns.map((col) => escapeField(resolve(row, col.key))).join(','),
  );

  return BOM + [headerLine, ...dataLines].join('\r\n') + '\r\n';
}
