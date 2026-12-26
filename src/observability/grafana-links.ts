// Deep links into Grafana Explore for the system-admin request lookup.
// Built only from GRAFANA_URL (origin only), GRAFANA_LOKI_UID and GRAFANA_TEMPO_UID.
// Links carry the request/trace id and nothing else: never credentials or tokens.

type Env = Record<string, string | undefined>;

export interface GrafanaLinks {
  grafanaLogsUrl: string | null;
  grafanaTraceUrl: string | null;
}

const UID = /^[A-Za-z0-9_-]{1,64}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;

/** https origin (or http on localhost) with no credentials; anything else disables links. */
export function grafanaBase(env: Env): string | null {
  const raw = env.GRAFANA_URL?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function explore(base: string, uid: string, type: 'loki' | 'tempo', query: Record<string, unknown>): string {
  const panes = {
    a: {
      datasource: uid,
      queries: [{ refId: 'A', datasource: { type, uid }, ...query }],
      range: { from: 'now-24h', to: 'now' },
    },
  };
  return `${base}/explore?schemaVersion=1&orgId=1&panes=${encodeURIComponent(JSON.stringify(panes))}`;
}

/**
 * `requestId` must already match REQUEST_ID_PATTERN (letters, digits, . _ -), so it is safe inside
 * the quoted queries. `traceId` (from the audit row, if any) selects the trace directly.
 */
export function buildGrafanaLinks(requestId: string, traceId: string | undefined, env: Env = process.env): GrafanaLinks {
  const base = grafanaBase(env);
  const lokiUid = env.GRAFANA_LOKI_UID?.trim();
  const tempoUid = env.GRAFANA_TEMPO_UID?.trim();
  const service = (env.OTEL_SERVICE_NAME?.trim() || 'evuze-api').replace(/[^A-Za-z0-9_.-]/g, '');
  const logs =
    base && lokiUid && UID.test(lokiUid)
      ? explore(base, lokiUid, 'loki', {
          expr: `{service_name="${service}"} | correlationId="${requestId}"`,
          queryType: 'range',
        })
      : null;
  let trace: string | null = null;
  if (base && tempoUid && UID.test(tempoUid)) {
    trace = explore(base, tempoUid, 'tempo', {
      queryType: 'traceql',
      query: traceId && TRACE_ID.test(traceId) ? traceId : `{ span.app.request_id = "${requestId}" }`,
    });
  }
  return { grafanaLogsUrl: logs, grafanaTraceUrl: trace };
}
