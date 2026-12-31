import { redactDeep, redactString } from '../observability/redact';

/** Deep copy where sensitive KEYS are redacted (shared redaction) and token-like STRINGS are scrubbed. */
export function redactMetadata(value: unknown): unknown {
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return redactString(v);
    if (v === null || typeof v !== 'object' || depth > 8) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, depth + 1)]),
    );
  };
  return walk(redactDeep(value), 0);
}

export interface AuditRow {
  id: string;
  actorId: string | null;
  actorRole: string | null;
  actorEmail: string | null;
  targetId: string | null;
  targetType: string | null;
  action: string | null;
  outcome: string;
  ip: string | null;
  userAgent: string | null;
  correlationId: string | null;
  metadata: unknown;
  createdAt: Date;
}

/**
 * Row shape of GET /system-admin/audit-logs. Actor e-mail, IP address and user agent are NOT
 * returned (personal data nobody needs to browse); metadata goes through the shared redaction.
 */
export function toAuditLogView(r: AuditRow) {
  return {
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    action: r.action,
    outcome: r.outcome,
    actorId: r.actorId,
    actorRole: r.actorRole,
    entity: r.targetType,
    targetId: r.targetId,
    correlationId: r.correlationId,
    metadata: redactMetadata(r.metadata),
  };
}
