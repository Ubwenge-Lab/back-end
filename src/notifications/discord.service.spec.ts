import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { DiscordService } from './discord.service';
import {
  DEFAULT_DISCORD_POLICY,
  DiscordThrottle,
  LoginFailureSummary,
  buildAuditPost,
  routeShape,
} from './discord-policy';

jest.mock('axios');
const post = axios.post as jest.Mock;

const cfg = (env: Record<string, string> = {}) =>
  ({ get: (k: string) => ({ DISCORD_WEBHOOK_URL: 'https://example.invalid/hook', ...env })[k] }) as unknown as ConfigService;

const flush = () => new Promise((r) => setImmediate(r));

describe('discord policy', () => {
  it('allow-lists only 5xx and admin actions; everything else is null', () => {
    expect(buildAuditPost({ action: 'LOGIN_FAILURE', outcome: 'FAILURE' })).toBeNull();
    expect(buildAuditPost({ action: 'PATIENT_CONSENT_FAILED', outcome: 'FAILURE' })).toBeNull();
    expect(buildAuditPost({ action: 'POS_SALE', outcome: 'FAILURE' })).toBeNull();
    expect(buildAuditPost({ action: 'HTTP_500', outcome: 'FAILURE', metadata: { path: 'GET /orders' } })).not.toBeNull();
    expect(buildAuditPost({ action: 'ADMIN_PASSWORD_RESET', outcome: 'SUCCESS' })).not.toBeNull();
  });

  it('never carries personal data, stacks or messages from metadata', () => {
    const p = buildAuditPost({
      action: 'HTTP_500',
      outcome: 'FAILURE',
      metadata: {
        path: 'GET /patients/0f8fad5b-d9cb-469f-a165-70867728950e/jane@example.test?token=abc',
        message: 'boom for jane@example.test',
        stack: 'at secret.ts',
        email: 'jane@example.test',
      },
    })!;
    const text = JSON.stringify(p);
    expect(text).not.toMatch(/jane|example\.test|boom|secret|token|0f8fad5b/);
    expect(p.fields[0].value).toBe('GET /patients/:id/:id');
  });

  it('routeShape bounds and strips ids', () => {
    expect(routeShape('GET /orders/12345')).toBe('GET /orders/:id');
    expect(routeShape(undefined)).toBe('unknown');
    expect(routeShape('x'.repeat(500)).length).toBeLessThanOrEqual(120);
  });

  it('throttle: dedupes a key, enforces the global gap and the hourly cap', () => {
    const t = new DiscordThrottle({ ...DEFAULT_DISCORD_POLICY, maxPerHour: 3, minGapMs: 1000, dedupeMs: 60_000 });
    expect(t.check('a', 0)).toEqual({ send: true });
    expect(t.check('a', 5000)).toEqual({ send: false, reason: 'dedupe' });
    expect(t.check('b', 500)).toEqual({ send: false, reason: 'min_gap' });
    expect(t.check('b', 2000)).toEqual({ send: true });
    expect(t.check('c', 4000)).toEqual({ send: true });
    expect(t.check('d', 8000)).toEqual({ send: false, reason: 'hourly_cap' });
    expect(t.check('d', 3_700_000)).toEqual({ send: true });
  });

  it('failed-login summary: silent below threshold, then one count-only message per window', () => {
    const s = new LoginFailureSummary({ ...DEFAULT_DISCORD_POLICY, loginThreshold: 5, loginWindowMs: 900_000 });
    for (let i = 0; i < 4; i++) expect(s.record(i * 1000)).toBeNull();
    const msg = s.record(5000)!;
    expect(msg.description).toContain('5 failed');
    expect(msg.fields).toEqual([]);
    for (let i = 0; i < 20; i++) expect(s.record(10_000 + i * 1000)).toBeNull();
    expect(s.record(1_000_000)).toBeNull(); // new window, count 1
  });
});

describe('DiscordService', () => {
  beforeEach(() => {
    post.mockReset();
    post.mockResolvedValue({});
  });

  it('does nothing without a webhook', async () => {
    const svc = new DiscordService({ get: () => undefined } as unknown as ConfigService);
    svc.notifyAudit({ action: 'HTTP_500', outcome: 'FAILURE', metadata: { path: 'GET /x' } });
    await flush();
    expect(post).not.toHaveBeenCalled();
  });

  it('posts a 5xx once, de-duplicated by route', async () => {
    const svc = new DiscordService(cfg());
    for (let i = 0; i < 5; i++) svc.notifyAudit({ action: 'HTTP_500', outcome: 'FAILURE', metadata: { path: 'GET /orders' } });
    await flush();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('never posts a single failed login or a consent failure', async () => {
    const svc = new DiscordService(cfg());
    svc.notifyAudit({ action: 'LOGIN_FAILURE', outcome: 'FAILURE', metadata: { email: 'a@b.test' } });
    svc.notifyAudit({ action: 'PATIENT_CONSENT_FAILED', outcome: 'FAILURE' });
    await flush();
    expect(post).not.toHaveBeenCalled();
  });

  it('a webhook failure never throws and never logs the URL', async () => {
    post.mockRejectedValue(Object.assign(new Error('https://example.invalid/hook failed'), { name: 'AxiosError' }));
    const svc = new DiscordService(cfg());
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    svc.notifyAudit({ action: 'HTTP_500', outcome: 'FAILURE', metadata: { path: 'GET /y' } });
    await flush();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('example.invalid');
  });
});
