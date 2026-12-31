import { Logger } from '@nestjs/common';
import { RedisThrottlerStorage } from './redis-throttler.storage';

describe('RedisThrottlerStorage fail-open', () => {
  it('unreachable Redis: counts in memory, never throws, warns once', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const s = new RedisThrottlerStorage('redis://127.0.0.1:1');
    const r: any[] = [];
    for (let i = 0; i < 5; i++) r.push(await s.increment('k', 60000, 3, 60000, 'default'));
    expect(r.map((x) => x.totalHits)).toEqual([1, 2, 3, 4, 4]);
    expect(r[3].isBlocked).toBe(true);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('Redis unreachable'))).toHaveLength(1);
    await s.close();
    warn.mockRestore();
  });
});
