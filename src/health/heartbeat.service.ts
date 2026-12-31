import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import axios from 'axios';
import { PrismaHealthIndicator } from './prisma.health';

/** Valid heartbeat target: http(s) URL. Anything else (or unset) disables the heartbeat. */
export function heartbeatUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.HEARTBEAT_URL?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Dead-man's-switch ping (Healthchecks.io style). Every 5 minutes, only when HEARTBEAT_URL is set
 * AND the liveness and database-readiness checks pass, so a missing ping means "not healthy".
 * Note: the readiness check touches the database, so enable it only where that is acceptable
 * (an always-on database), not on a scale-to-zero free database.
 */
@Injectable()
export class HeartbeatService {
  private readonly logger = new Logger(HeartbeatService.name);

  constructor(private readonly prismaHealth: PrismaHealthIndicator) {}

  @Cron('*/5 * * * *', { name: 'heartbeat-ping' })
  async handleCron(): Promise<void> {
    await this.tick();
  }

  /** Returns true when a ping was sent. Never throws; never logs the URL. */
  async tick(env: Record<string, string | undefined> = process.env): Promise<boolean> {
    const url = heartbeatUrl(env);
    if (!url) return false;
    // Liveness: this code is running on a responsive event loop (same meaning as GET /api/health/live).
    // Readiness: the database answers (same check as GET /api/health/ready).
    const db = await this.prismaHealth.isHealthy('database');
    if (db?.database?.status !== 'up') {
      this.logger.warn('Heartbeat skipped: readiness check failed');
      return false;
    }
    try {
      await axios.get(url, { timeout: 5000, validateStatus: (s) => s >= 200 && s < 300 });
      return true;
    } catch {
      this.logger.warn('Heartbeat ping failed');
      return false;
    }
  }
}
