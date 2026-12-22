/** Collects every object key (recursively, through arrays) that matches `pattern`. */
export function forbiddenKeys(
  value: unknown,
  pattern = /password|hash|token|secret|license|email/i,
  path = '$',
): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => forbiddenKeys(v, pattern, `${path}[${i}]`));
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.entries(value as Record<string, unknown>).flatMap(
      ([k, v]) => [
        ...(pattern.test(k) ? [`${path}.${k}`] : []),
        ...forbiddenKeys(v, pattern, `${path}.${k}`),
      ],
    );
  }
  return [];
}
