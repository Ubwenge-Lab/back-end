import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { getCorrelationId } from "../logger/correlation.storage";
import { DiscordService } from "../notifications/discord.service";
import { ListPage, toListPage } from "../common/utils/pagination";
import { redactMetadata, toAuditLogView } from "./audit-view";
import { fromKigaliWallClock } from "../common/time/kigali";
import { reportSilentFailure } from '../observability/silent-failure';
export interface WriteAuditParams {
    actorId?: string;
    actorRole?: string;
    actorEmail?: string;
    action: string;
    targetType: string;
    targetId?: string;
    outcome?: 'SUCCESS' | 'FAILURE';
    ip?: string;
    userAgent?: string;
    metadata?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
    private readonly logger = new Logger(AuditService.name)

    constructor(private readonly prisma: PrismaService, private readonly discord: DiscordService) { }

    async log(params: WriteAuditParams): Promise<void> {
        const correlationId = getCorrelationId() || undefined

        try {
            await this.prisma.auditLog.create({
                data: {
                    actorId: params.actorId,
                    actorRole: params.actorRole,
                    actorEmail: params.actorEmail,
                    targetId: params.targetId,
                    targetType: params.targetType,
                    action: params.action,
                    outcome: params.outcome ?? 'SUCCESS',
                    ip: params.ip,
                    userAgent: params.userAgent,
                    correlationId: correlationId,
                    metadata: params.metadata as any ?? {},
                },
            })
            // Low-urgency feed: the Discord service applies an allow-list and throttles (no personal data).
            this.discord.notifyAudit({ action: params.action, outcome: params.outcome, metadata: params.metadata })
        } catch (error) {
            reportSilentFailure('audit', 'write', error)
            this.logger.error(`AuditService: failed to write log [action=${params.action}]`, error instanceof Error ? error.stack : String(error),)
        }
    }

    async deleteOldLogs(cutoffDate: Date): Promise<number> {
        try {
            const { count } = await this.prisma.auditLog.deleteMany({
                where: {
                    createdAt: {
                        lt: cutoffDate,
                    }
                }
            })
            if (count > 0) {
                this.logger.log(`AuditService: Successfully deleted ${count} old audit logs.`)
            }
            return count
        } catch (error) {
            reportSilentFailure('audit', 'cleanup', error)
            this.logger.error('AuditService: failed to delete old logs', error instanceof Error ? error.stack : String(error));
            return 0
        }
    }

    async findMany(filters: {
        action?: string;
        actorRole?: string;
        targetType?: string;
        outcome?: string;
        limit?: number;
        offset?: number;
    }) {
        const { action, actorRole, targetType, outcome, limit = 50, offset = 0 } = filters;

        const where: Record<string, unknown> = {}
        if (action) where.action = action;
        if (actorRole) where.actorRole = actorRole;
        if (targetType) where.targetType = targetType;
        if (outcome) where.outcome = outcome;

        const [items, total] = await Promise.all([
            this.prisma.auditLog.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: Math.min(limit, 500),
                skip: offset,
            }),
            this.prisma.auditLog.count({ where }),
        ]);

        // Legacy route: same fields as before, but metadata now goes through the shared redaction.
        return { items: items.map((r) => ({ ...r, metadata: redactMetadata(r.metadata) })), total, limit, offset }
    }

    /**
     * Bounded, cursor-paged audit browser for GET /system-admin/audit-logs (newest first).
     * `from`/`to`: ISO instants, or YYYY-MM-DD meaning the whole Kigali day.
     */
    async listPage(
        filters: { action?: string; actorId?: string; entity?: string; from?: string; to?: string },
        page: { take: number; cursor?: string },
    ): Promise<ListPage<ReturnType<typeof toAuditLogView>>> {
        const where: Record<string, unknown> = {}
        if (filters.action) where.action = filters.action
        if (filters.actorId) where.actorId = filters.actorId
        if (filters.entity) where.targetType = filters.entity
        const range: { gte?: Date; lte?: Date } = {}
        if (filters.from) range.gte = parseBound(filters.from, 'from')
        if (filters.to) range.lte = parseBound(filters.to, 'to')
        if (range.gte && range.lte && range.gte > range.lte) {
            throw new BadRequestException('from must be before to')
        }
        if (range.gte || range.lte) where.createdAt = range

        const [rows, total] = await Promise.all([
            this.prisma.auditLog.findMany({
                where,
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: page.take + 1,
                ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
            }),
            this.prisma.auditLog.count({ where }),
        ])
        const result = toListPage(rows, page.take, total)
        return { ...result, items: result.items.map((r) => toAuditLogView(r as any)) }
    }
}

const MAX_FILTER_LEN = 100

/** YYYY-MM-DD = start (from) / end (to) of that Kigali day; otherwise an ISO instant. */
export function parseBound(raw: string, which: 'from' | 'to'): Date {
    const s = raw.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        try {
            return fromKigaliWallClock(s, which === 'from' ? '00:00:00.000' : '23:59:59.999')
        } catch {
            throw new BadRequestException(`${which} is not a valid date`)
        }
    }
    const d = new Date(s)
    if (Number.isNaN(d.getTime())) throw new BadRequestException(`${which} is not a valid date`)
    return d
}

export function cleanFilter(name: string, v?: string): string | undefined {
    if (v === undefined || v === '') return undefined
    if (v.length > MAX_FILTER_LEN) throw new BadRequestException(`${name} is too long`)
    return v
}
