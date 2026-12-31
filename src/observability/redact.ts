// Shared, dependency-free redaction used by the logger, Sentry and tests.
// Keys are matched case-insensitively after stripping "_" and "-" so that
// refresh_token, Refresh-Token and refreshToken are all treated the same.

export const REDACTED = '[REDACTED]';

// Exact (normalised) key names.
const EXACT_KEYS = new Set([
  'password', 'confirmpassword', 'newpassword', 'currentpassword', 'temppassword', 'oldpassword',
  'passwd', 'pwd', 'pin',
  'token', 'refreshtoken', 'accesstoken', 'idtoken', 'resettoken', 'verificationtoken',
  'otp', 'code', 'verificationcode', 'resetcode', 'smscode',
  'secret', 'apikey', 'privatekey', 'clientsecret',
  'authorization', 'cookie', 'setcookie', 'jwt',
  'cardnumber', 'cardno', 'pan', 'cvv', 'cvc', 'expirydate', 'cardexpiry',
  'phone', 'phonenumber', 'msisdn', 'mobile', 'mobilenumber',
  'nationalid', 'nid', 'idnumber', 'passportnumber', 'ssn', 'insurancenumber', 'membernumber',
  'storagekey', 'objectkey', 'documentkey', 'signedurl', 'downloadurl', 'fileurl',
  'rdbcertificate', 'pharmacylicense', 'businessregistration', 'hospitallicense',
]);

// Any key that merely contains one of these fragments is also redacted.
const FRAGMENTS = ['password', 'secret', 'token', 'authorization', 'cookie', 'apikey', 'privatekey', 'cardnumber'];

function normalise(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const k = normalise(key);
  if (EXACT_KEYS.has(k)) return true;
  return FRAGMENTS.some((f) => k.includes(f));
}

/** Deep copy with sensitive keys replaced. Cycle-safe and depth-limited. */
export function redactDeep(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth > 8) return '[TRUNCATED]';
  if (seen.has(value as object)) return '[CIRCULAR]';
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1, seen));
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? REDACTED : redactDeep(v, depth + 1, seen);
  }
  return out;
}

/** Scrubs bearer tokens and JWT-looking strings out of free text. */
export function redactString(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    // Signed storage URLs (S3/R2 presigned): the signature grants access, drop the whole URL.
    .replace(/https?:\/\/[^\s"'<>]*(?:X-Amz-(?:Signature|Credential)|[?&]Signature=)[^\s"'<>]*/gi, '[REDACTED_URL]')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED);
}

/** URL path without the query string (query strings can carry phone/email/ids). */
export function pathOnly(url: string | undefined): string {
  return (url ?? '').split('?')[0];
}
