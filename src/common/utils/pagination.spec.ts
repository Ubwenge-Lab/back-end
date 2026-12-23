import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
  toListPage,
} from './pagination';

describe('list pagination helpers', () => {
  it('defaults to a generous cap and clamps to the max', () => {
    expect(DEFAULT_LIST_LIMIT).toBe(100);
    expect(parseListPageParams()).toEqual({ take: 100, cursor: undefined });
    expect(parseListPageParams('25', 'abc').take).toBe(25);
    expect(parseListPageParams('100000').take).toBe(MAX_LIST_LIMIT);
    expect(parseListPageParams('', '').cursor).toBeUndefined();
  });

  it.each(['0', '-1', 'abc', '1.5'])('rejects limit=%s', (v) => {
    expect(() => parseListPageParams(v)).toThrow(BadRequestException);
  });

  it('rejects an oversized cursor', () => {
    expect(() => parseListPageParams('5', 'x'.repeat(65))).toThrow(
      BadRequestException,
    );
  });

  it('toListPage trims the look-ahead row and exposes the next cursor', () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(toListPage(rows, 2, 7)).toEqual({
      items: [{ id: 'a' }, { id: 'b' }],
      total: 7,
      nextCursor: 'b',
    });
    expect(toListPage(rows, 3, 3)).toEqual({
      items: rows,
      total: 3,
      nextCursor: null,
    });
    expect(toListPage([], 3, 0).nextCursor).toBeNull();
  });

  it('sendListPage returns the plain array and sets private/no-store + paging headers', () => {
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => (headers[k] = v) };
    const body = sendListPage(res as any, {
      items: [{ id: 'a' }],
      total: 5,
      nextCursor: 'a',
    });
    expect(body).toEqual([{ id: 'a' }]);
    expect(headers['Cache-Control']).toBe('private, no-store');
    expect(headers['X-Total-Count']).toBe('5');
    expect(headers['X-Next-Cursor']).toBe('a');

    const h2: Record<string, string> = {};
    sendListPage({ setHeader: (k: string, v: string) => (h2[k] = v) } as any, {
      items: [],
      total: 0,
      nextCursor: null,
    });
    expect(h2['X-Next-Cursor']).toBeUndefined();
  });
});
