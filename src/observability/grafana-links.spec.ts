import { buildGrafanaLinks, grafanaBase } from './grafana-links';

const ENV = { GRAFANA_URL: 'https://example.grafana.net', GRAFANA_LOKI_UID: 'loki-uid', GRAFANA_TEMPO_UID: 'tempo_uid' };
const ID = 'abcdef123456';
const panes = (u: string) => JSON.parse(decodeURIComponent(new URL(u).searchParams.get('panes')!)).a;

describe('buildGrafanaLinks', () => {
  it('no env means no links', () => {
    expect(buildGrafanaLinks(ID, undefined, {})).toEqual({ grafanaLogsUrl: null, grafanaTraceUrl: null });
    expect(buildGrafanaLinks(ID, undefined, { GRAFANA_URL: ENV.GRAFANA_URL })).toEqual({
      grafanaLogsUrl: null,
      grafanaTraceUrl: null,
    });
  });

  it('builds Loki and Tempo explore links from env only', () => {
    const l = buildGrafanaLinks(ID, undefined, ENV);
    const logs = panes(l.grafanaLogsUrl!);
    expect(l.grafanaLogsUrl!.startsWith('https://example.grafana.net/explore?')).toBe(true);
    expect(logs.datasource).toBe('loki-uid');
    expect(logs.queries[0].expr).toBe(`{service_name="evuze-api"} | correlationId="${ID}"`);
    expect(panes(l.grafanaTraceUrl!).queries[0].query).toBe(`{ span.app.request_id = "${ID}" }`);
  });

  it('uses the trace id directly when known', () => {
    const t = 'a'.repeat(32);
    expect(panes(buildGrafanaLinks(ID, t, ENV).grafanaTraceUrl!).queries[0].query).toBe(t);
  });

  it('only one link when only one data source uid is set', () => {
    const l = buildGrafanaLinks(ID, undefined, { GRAFANA_URL: ENV.GRAFANA_URL, GRAFANA_LOKI_UID: 'x' });
    expect(l.grafanaLogsUrl).not.toBeNull();
    expect(l.grafanaTraceUrl).toBeNull();
  });

  it('rejects unsafe values: credentials in the URL, http, bad uids; keeps origin only', () => {
    expect(grafanaBase({ GRAFANA_URL: 'https://user:pw@g.example' })).toBeNull();
    expect(grafanaBase({ GRAFANA_URL: 'http://g.example' })).toBeNull();
    expect(grafanaBase({ GRAFANA_URL: 'javascript:alert(1)' })).toBeNull();
    expect(grafanaBase({ GRAFANA_URL: 'https://g.example/path?token=x#y' })).toBe('https://g.example');
    expect(buildGrafanaLinks(ID, undefined, { ...ENV, GRAFANA_LOKI_UID: 'a"b', GRAFANA_TEMPO_UID: '../x' })).toEqual({
      grafanaLogsUrl: null,
      grafanaTraceUrl: null,
    });
  });
});
