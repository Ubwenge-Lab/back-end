import { Logger } from '@nestjs/common';
import {
  ThrottlerStorage,
  ThrottlerStorageService,
} from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import Redis from 'ioredis';

// KEYS[1]=hit counter, KEYS[2]=block flag. ARGV: ttl ms, limit, block duration ms.
// Mirrors the in-memory storage: hits over the limit start a block that lasts blockDuration.
const SCRIPT = `
local blocked = redis.call('PTTL', KEYS[2])
if blocked > 0 then
  local ttl = redis.call('PTTL', KEYS[1])
  return {tonumber(redis.call('GET', KEYS[1]) or '0'), ttl, 1, blocked}
end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
  return {hits, ttl, 1, tonumber(ARGV[3])}
end
return {hits, ttl, 0, 0}
`;

/**
 * Redis-backed counters shared by every instance, failing OPEN: when Redis is unreachable
 * (at boot or later) requests are counted in memory instead and exactly one warning is
 * logged per outage. Traffic is never blocked because Redis is down.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger('Throttler');
  private readonly redis: Redis;
  private readonly memory = new ThrottlerStorageService();
  private down = false;

  constructor(
    url: string,
    private readonly prefix = process.env.THROTTLE_REDIS_PREFIX ?? 'evuze:throttle:',
  ) {
    this.redis = new Redis(url, {
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 500,
      retryStrategy: (n) => Math.min(n * 500, 5000),
    });
    this.redis.on('error', () => this.markDown());
    this.redis.on('close', () => this.markDown());
    this.redis.on('ready', () => {
      if (this.down) this.logger.log('Redis is back; rate limits are shared again');
      this.down = false;
    });
  }

  private markDown() {
    if (this.down) return;
    this.down = true;
    this.logger.warn(
      'Redis unreachable: rate limiting falls back to in-memory counters (per instance) until it recovers',
    );
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    if (this.redis.status === 'ready') {
      try {
        const r = (await this.redis.eval(
          SCRIPT,
          2,
          `${this.prefix}${key}`,
          `${this.prefix}${key}:block`,
          ttl,
          limit,
          blockDuration,
        )) as number[];
        return {
          totalHits: Number(r[0]),
          timeToExpire: Math.max(1, Math.ceil(Number(r[1]) / 1000)),
          isBlocked: Number(r[2]) === 1,
          timeToBlockExpire: Math.ceil(Number(r[3]) / 1000),
        };
      } catch {
        this.markDown();
      }
    } else {
      this.markDown();
    }
    return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
  }

  async close() {
    this.memory.onApplicationShutdown();
    this.redis.disconnect();
  }
}
