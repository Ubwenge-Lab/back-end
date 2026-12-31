import { Injectable } from '@nestjs/common';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import { PrismaService } from '../prisma/prisma.service';

export const DB_PING_TIMEOUT_MS = 2000;

@Injectable()
export class PrismaHealthIndicator {
  constructor(
    private readonly prisma: PrismaService,
    private readonly indicators: HealthIndicatorService,
  ) {}

  /** Runs SELECT 1 with a short timeout. Reports only up/down, never error details. */
  async isHealthy(key: string, timeoutMs = DB_PING_TIMEOUT_MS): Promise<HealthIndicatorResult> {
    const indicator = this.indicators.check(key);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
        }),
      ]);
      return indicator.up();
    } catch {
      return indicator.down();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
