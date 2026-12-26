// Discord is a LOW-URGENCY feed, never a pager and never a log mirror.
// Pure policy: what may be posted, how it is worded, and the throttle state machine.
// Nothing here ever carries an email, a name, a phone number, a person id, a token or a request body.

export type DiscordKind = 'http_500' | 'admin_action' | 'login_failure_summary';

export interface DiscordPost {
  kind: DiscordKind;
  /** De-duplication key (no personal data). */
  key: string;
  title: string;
  description: string;
  color: number;
  fields: { name: string; value: string; inline?: boolean }[];
}

/** Audit actions that may reach Discord. Everything else is audit-row only. */
export const DISCORD_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  'HTTP_500',
  'ADMIN_PASSWORD_RESET',
  'JOB_RUN_TRIGGERED',
]);

export const LOGIN_FAILURE_ACTION = 'LOGIN_FAILURE';

export interface DiscordPolicyConfig {
  /** Same key at most once per this many ms. */
  dedupeMs: number;
  /** Minimum gap between any two posts. */
  minGapMs: number;
  /** Hard cap of posts per rolling hour. */
  maxPerHour: number;
  /** Failed-login summary: at most one message per window, only when at least `loginThreshold` failures. */
  loginWindowMs: number;
  loginThreshold: number;
}

export const DEFAULT_DISCORD_POLICY: DiscordPolicyConfig = {
  dedupeMs: 10 * 60_000,
  minGapMs: 5_000,
  maxPerHour: 20,
  loginWindowMs: 15 * 60_000,
  loginThreshold: 10,
};

export function policyFromEnv(env: Record<string, string | undefined> = process.env): DiscordPolicyConfig {
  const num = (raw: string | undefined, fallback: number, min: number) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= min ? n : fallback;
  };
  return {
    ...DEFAULT_DISCORD_POLICY,
    dedupeMs: num(env.DISCORD_DEDUPE_MINUTES, 10, 1) * 60_000,
    maxPerHour: Math.floor(num(env.DISCORD_MAX_PER_HOUR, 20, 1)),
  };
}

/** Reduces a "METHOD /path?x" label to a bounded route shape: ids and long tokens become :id, query dropped. */
export function routeShape(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return 'unknown';
  const noQuery = raw.split('?')[0];
  const out = noQuery
    .split('/')
    .map((seg) =>
      /^[0-9]+$/.test(seg) ||
      /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(seg) ||
      /^[0-9a-f]{16,}$/i.test(seg) ||
      seg.length > 32 ||
      seg.includes('@')
        ? ':id'
        : seg,
    )
    .join('/');
  return out.slice(0, 120);
}

const COLORS = { red: 0xe74c3c, amber: 0xf39c12 };

/** Builds the post for an audit row, or null when the event type is not allow-listed. */
export function buildAuditPost(row: { action: string; outcome?: string; metadata?: Record<string, unknown> }): DiscordPost | null {
  if (!DISCORD_ALLOWED_ACTIONS.has(row.action)) return null;
  if (row.action === 'HTTP_500') {
    const route = routeShape(row.metadata?.path);
    return {
      kind: 'http_500',
      key: `http_500:${route}`,
      title: 'Server error (5xx)',
      description: 'An unexpected server error was recorded. Details are in Sentry and the audit log.',
      color: COLORS.red,
      fields: [{ name: 'Route', value: route }],
    };
  }
  const label = row.action === 'ADMIN_PASSWORD_RESET' ? 'Admin password reset' : 'Background job run triggered';
  const outcome = row.outcome === 'FAILURE' ? 'FAILURE' : 'SUCCESS';
  return {
    kind: 'admin_action',
    key: `${row.action}:${outcome}`,
    title: label,
    description: `Security-relevant admin action (${outcome.toLowerCase()}). See the audit log for who and when.`,
    color: outcome === 'FAILURE' ? COLORS.red : COLORS.amber,
    fields: [],
  };
}

export interface Decision { send: boolean; reason?: 'dedupe' | 'min_gap' | 'hourly_cap' }

/** In-memory throttle: per-key dedupe, global minimum gap and hard hourly cap. */
export class DiscordThrottle {
  private lastByKey = new Map<string, number>();
  private sent: number[] = [];
  private lastSent: number | undefined;

  constructor(private readonly cfg: DiscordPolicyConfig = DEFAULT_DISCORD_POLICY) {}

  check(key: string, now: number = Date.now()): Decision {
    this.sent = this.sent.filter((t) => now - t < 3_600_000);
    if (this.sent.length >= this.cfg.maxPerHour) return { send: false, reason: 'hourly_cap' };
    const last = this.lastByKey.get(key);
    if (last !== undefined && now - last < this.cfg.dedupeMs) return { send: false, reason: 'dedupe' };
    if (this.lastSent !== undefined && now - this.lastSent < this.cfg.minGapMs) return { send: false, reason: 'min_gap' };
    this.lastByKey.set(key, now);
    this.sent.push(now);
    this.lastSent = now;
    if (this.lastByKey.size > 500) {
      for (const [k, t] of this.lastByKey) if (now - t >= this.cfg.dedupeMs) this.lastByKey.delete(k);
    }
    return { send: true };
  }
}

/** Counts failed logins; yields a summary (count only, no identifiers) at most once per window. */
export class LoginFailureSummary {
  private count = 0;
  private windowStart: number | undefined;
  private lastSent: number | undefined;

  constructor(private readonly cfg: DiscordPolicyConfig = DEFAULT_DISCORD_POLICY) {}

  record(now: number = Date.now()): DiscordPost | null {
    if (this.windowStart === undefined || now - this.windowStart >= this.cfg.loginWindowMs) {
      this.windowStart = now;
      this.count = 0;
    }
    this.count += 1;
    if (this.count < this.cfg.loginThreshold) return null;
    if (this.lastSent !== undefined && now - this.lastSent < this.cfg.loginWindowMs) return null;
    const count = this.count;
    const minutes = Math.max(1, Math.round((now - this.windowStart) / 60_000));
    this.lastSent = now;
    this.count = 0;
    return {
      kind: 'login_failure_summary',
      key: 'login_failure_summary',
      title: 'Repeated failed sign-ins',
      description: `${count} failed sign-in attempts in about ${minutes} minute(s). No identifiers are included; check the audit log and rate limits.`,
      color: COLORS.amber,
      fields: [],
    };
  }
}
