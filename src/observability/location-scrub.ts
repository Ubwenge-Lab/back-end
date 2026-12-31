// A caller's position (lat/lng query params) is never stored or logged.
// App logs only carry the route template; this covers the two other places
// where a raw query string could travel: OpenTelemetry HTTP spans and Sentry.

const LOCATION_PARAM = /^(lat|lng|latitude|longitude)$/i;

/** Replace the values of lat/lng-style params in a query string (with or without '?'). */
export function scrubLocationQuery(query: string): string {
  if (!query) return query;
  const lead = query.startsWith('?') ? '?' : '';
  return (
    lead +
    query
      .slice(lead.length)
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=');
        const key = eq === -1 ? pair : pair.slice(0, eq);
        let decoded = key;
        try {
          decoded = decodeURIComponent(key);
        } catch {
          /* keep raw key */
        }
        return LOCATION_PARAM.test(decoded) ? `${key}=[REDACTED]` : pair;
      })
      .join('&')
  );
}

/** Same for a full URL or request target. */
export function scrubLocationUrl(url: string): string {
  const i = url.indexOf('?');
  if (i === -1) return url;
  const hash = url.indexOf('#', i);
  const end = hash === -1 ? url.length : hash;
  return (
    url.slice(0, i) + scrubLocationQuery(url.slice(i, end)) + url.slice(end)
  );
}

/**
 * OpenTelemetry http requestHook: overwrite the URL attributes the HTTP
 * instrumentation set from the raw request (old and stable semconv names) with
 * lat/lng-scrubbed versions.
 */
export function scrubSpanLocation(
  span: { setAttribute(key: string, value: string): unknown },
  request: unknown,
): void {
  const req = request as {
    url?: unknown;
    headers?: Record<string, string | string[] | undefined>;
    socket?: { encrypted?: boolean };
  };
  if (typeof req?.url !== 'string' || !req.url.includes('?')) return;
  const target = scrubLocationUrl(req.url);
  const q = target.indexOf('?');
  const host = req.headers?.host;
  const proto = req.socket?.encrypted ? 'https' : 'http';
  span.setAttribute('http.target', target);
  span.setAttribute('url.query', target.slice(q + 1));
  if (typeof host === 'string') {
    span.setAttribute('http.url', `${proto}://${host}${target}`);
    span.setAttribute('url.full', `${proto}://${host}${target}`);
  }
}
