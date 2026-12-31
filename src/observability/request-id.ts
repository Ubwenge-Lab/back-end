// One definition of an acceptable request id, shared by the correlation middleware,
// the exception filter (response correlationId == Sentry tag) and the system-admin lookup.

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

/** The client-supplied x-request-id if it is a safe token, otherwise undefined. */
export function acceptRequestId(raw: unknown): string | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && REQUEST_ID_PATTERN.test(v) ? v : undefined;
}
