import * as Sentry from '@sentry/nestjs';
import { isExpectedClientError } from './sentry-scrub';
import { hashUserId } from './sentry-context-hash';
import { activeTraceId } from './trace-context';

export { hashUserId };

/** Only 5xx and unexpected (non-HTTP) exceptions are worth a Sentry event. */
export function shouldReportToSentry(exception: unknown, status: number): boolean {
  return status >= 500 && !isExpectedClientError(exception);
}

interface RequestLike {
  user?: { sub?: unknown; role?: unknown };
}

/** Capture with the tags that make the event findable: requestId (== response correlationId), role, hashed user. */
export function captureServerError(exception: unknown, request: RequestLike, requestId: string, path: string): void {
  Sentry.withScope((scope) => {
    scope.setTag('requestId', requestId);
    scope.setTag('correlationId', requestId);
    const traceId = activeTraceId();
    if (traceId) scope.setTag('traceId', traceId);
    const user = request.user;
    if (user && typeof user.role === 'string') scope.setTag('role', user.role);
    if (user && typeof user.sub === 'string') scope.setUser({ id: hashUserId(user.sub) });
    scope.setExtra('path', path);
    Sentry.captureException(exception);
  });
}
