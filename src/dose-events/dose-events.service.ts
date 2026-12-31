import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { fromKigaliWallClock, toKigaliParts } from '../common/time/kigali';
import {
  ListPage,
  ListPageParams,
  toListPage,
} from '../common/utils/pagination';
import { RecordDoseEventDto } from './dto/dose-event.dto';

export const MAX_PAST_MS = 60 * 24 * 3600_000;
export const MAX_FUTURE_MS = 24 * 3600_000;
export const CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_LIST_RANGE_DAYS = 62;
const DAY_MS = 24 * 3600_000;
const SUMMARY_ROW_CAP = 5000;

export interface DoseEventView {
  id: string;
  reminderId: string;
  scheduledAt: Date;
  status: 'TAKEN' | 'SKIPPED';
  recordedAt: Date;
}

/** True when the table is missing, i.e. the migration has not been applied yet. */
export function isMissingTable(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2021'
  );
}

function parseDate(v: string, field: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new BadRequestException(`${field} is not a valid date`);
  return d;
}

@Injectable()
export class DoseEventsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Runs a query; a missing table (migration not applied) becomes a plain 404 so clients degrade. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (isMissingTable(e))
        throw new NotFoundException('Dose log is not available yet');
      throw e;
    }
  }

  /** Idempotent on (userId, reminderId, scheduledAt): a retry returns the same row. */
  async record(
    userId: string,
    dto: RecordDoseEventDto,
    now: Date = new Date(),
  ): Promise<DoseEventView> {
    const scheduledAt = parseDate(dto.scheduledAt, 'scheduledAt');
    if (scheduledAt.getTime() < now.getTime() - MAX_PAST_MS)
      throw new BadRequestException('scheduledAt is more than 60 days old');
    if (scheduledAt.getTime() > now.getTime() + MAX_FUTURE_MS)
      throw new BadRequestException('scheduledAt is more than 1 day ahead');
    const recordedAt = dto.recordedAt
      ? parseDate(dto.recordedAt, 'recordedAt')
      : now;
    if (recordedAt.getTime() > now.getTime() + CLOCK_SKEW_MS)
      throw new BadRequestException('recordedAt cannot be in the future');

    return this.guard(() =>
      this.prisma.doseEvent.upsert({
        where: {
          userId_reminderId_scheduledAt: {
            userId,
            reminderId: dto.reminderId.toLowerCase(),
            scheduledAt,
          },
        },
        create: {
          userId,
          reminderId: dto.reminderId.toLowerCase(),
          scheduledAt,
          status: dto.status,
          recordedAt,
        },
        update: { status: dto.status, recordedAt },
        select: SELECT,
      }),
    );
  }

  async list(
    userId: string,
    from: string,
    to: string,
    page: ListPageParams,
  ): Promise<ListPage<DoseEventView>> {
    const f = parseDate(from, 'from');
    const t = parseDate(to, 'to');
    if (t <= f) throw new BadRequestException('to must be after from');
    if (t.getTime() - f.getTime() > MAX_LIST_RANGE_DAYS * DAY_MS)
      throw new BadRequestException(
        `range cannot exceed ${MAX_LIST_RANGE_DAYS} days`,
      );
    const where = { userId, scheduledAt: { gte: f, lt: t } };
    return this.guard(async () => {
      const [rows, total] = await Promise.all([
        this.prisma.doseEvent.findMany({
          where,
          orderBy: [{ scheduledAt: 'desc' }, { id: 'desc' }],
          take: page.take + 1,
          ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
          select: SELECT,
        }),
        this.prisma.doseEvent.count({ where }),
      ]);
      return toListPage(rows, page.take, total);
    });
  }

  /**
   * Counts of what is stored for the Kigali calendar day (period=day) or the
   * 7 Kigali days starting at `date` (period=week). No denominator: the app
   * knows its own schedule.
   */
  async summary(
    userId: string,
    date: string | undefined,
    period: 'day' | 'week',
  ) {
    const day = date ?? toKigaliParts(new Date()).date;
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      Number.isNaN(new Date(day).getTime())
    )
      throw new BadRequestException('date must be YYYY-MM-DD');
    const start = fromKigaliWallClock(day, '00:00:00.000');
    if (toKigaliParts(start).date !== day)
      throw new BadRequestException('date must be a real calendar date');
    const days = period === 'week' ? 7 : 1;
    const end = new Date(start.getTime() + days * DAY_MS);

    const rows = await this.guard(() =>
      this.prisma.doseEvent.findMany({
        where: { userId, scheduledAt: { gte: start, lt: end } },
        select: { scheduledAt: true, status: true },
        take: SUMMARY_ROW_CAP,
      }),
    );
    const buckets = new Map<string, { taken: number; skipped: number }>();
    for (let i = 0; i < days; i++)
      buckets.set(toKigaliParts(new Date(start.getTime() + i * DAY_MS)).date, {
        taken: 0,
        skipped: 0,
      });
    let taken = 0;
    let skipped = 0;
    for (const r of rows) {
      const b = buckets.get(toKigaliParts(r.scheduledAt).date);
      if (!b) continue;
      if (r.status === 'TAKEN') {
        b.taken++;
        taken++;
      } else {
        b.skipped++;
        skipped++;
      }
    }
    return {
      period,
      from: start.toISOString(),
      to: end.toISOString(),
      taken,
      skipped,
      days: [...buckets.entries()].map(([d, c]) => ({ date: d, ...c })),
    };
  }
}

const SELECT = {
  id: true,
  reminderId: true,
  scheduledAt: true,
  status: true,
  recordedAt: true,
} as const;
