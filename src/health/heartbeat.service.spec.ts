import axios from 'axios';
import { HeartbeatService, heartbeatUrl } from './heartbeat.service';

jest.mock('axios');
const get = axios.get as jest.Mock;

const up = { database: { status: 'up' } };
const down = { database: { status: 'down' } };
const URL_ENV = { HEARTBEAT_URL: 'https://hc.example.invalid/ping/abc' };

function svc(result: unknown) {
  const health = { isHealthy: jest.fn().mockResolvedValue(result) };
  return { s: new HeartbeatService(health as any), health };
}

describe('HeartbeatService', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ status: 200 });
  });

  it('does nothing and never touches the database when HEARTBEAT_URL is unset', async () => {
    const { s, health } = svc(up);
    expect(await s.tick({})).toBe(false);
    expect(health.isHealthy).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('pings once when the database check passes', async () => {
    const { s } = svc(up);
    expect(await s.tick(URL_ENV)).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe('https://hc.example.invalid/ping/abc');
  });

  it('does not ping when the database check fails', async () => {
    const { s } = svc(down);
    expect(await s.tick(URL_ENV)).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it('a failing ping never throws and never logs the URL', async () => {
    get.mockRejectedValue(new Error('https://hc.example.invalid/ping/abc refused'));
    const { s } = svc(up);
    const warn = jest.spyOn((s as any).logger, 'warn').mockImplementation(() => undefined);
    await expect(s.tick(URL_ENV)).resolves.toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hc.example');
  });

  it('rejects non-http URLs', () => {
    expect(heartbeatUrl({ HEARTBEAT_URL: 'file:///etc/passwd' })).toBeNull();
    expect(heartbeatUrl({ HEARTBEAT_URL: 'not a url' })).toBeNull();
    expect(heartbeatUrl({ HEARTBEAT_URL: '  ' })).toBeNull();
  });
});
