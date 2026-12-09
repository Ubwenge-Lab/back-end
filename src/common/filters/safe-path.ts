/**
 * Request label for logs, Sentry, audit metadata and alert emails.
 *
 * Never includes the query string (it can carry tokens, codes or PII). Prefers
 * the matched route template (`/patients/:id`) so record ids are not logged
 * either; falls back to the URL path with the query string stripped.
 */
export function safeRequestLabel(request: {
  method?: string;
  url?: string;
  originalUrl?: string;
  baseUrl?: string;
  route?: { path?: string };
}): string {
  const method = request.method ?? 'UNKNOWN';
  if (request.route?.path) {
    return `${method} ${(request.baseUrl ?? '') + request.route.path}`;
  }
  const raw = request.originalUrl ?? request.url ?? '';
  return `${method} ${raw.split('?')[0].split('#')[0] || 'unmatched'}`;
}
