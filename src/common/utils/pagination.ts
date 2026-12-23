import { BadRequestException } from '@nestjs/common';
import type { Response } from 'express';

/**
 * Cursor pagination for routes that historically returned an unbounded plain array.
 * The response body stays a plain array; paging info travels in headers:
 *   X-Total-Count  number of rows matching the filter (all pages)
 *   X-Next-Cursor  id of the last returned row, only present when more rows exist;
 *                  pass it back as ?cursor= to get the next page
 * Default is deliberately generous (100) so existing "show everything" screens keep
 * working for realistic accounts, while a pathological account can no longer return
 * megabytes. Clients can compare X-Total-Count with the array length to detect truncation.
 */
export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 200;

export interface ListPageParams {
  take: number;
  cursor?: string;
}

export function parseListPageParams(
  limit?: string | number,
  cursor?: string,
): ListPageParams {
  let take = DEFAULT_LIST_LIMIT;
  if (limit !== undefined && limit !== null && limit !== '') {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1) {
      throw new BadRequestException('limit must be a positive integer');
    }
    take = Math.min(n, MAX_LIST_LIMIT);
  }
  if (cursor !== undefined && cursor !== '' && cursor.length > 64) {
    throw new BadRequestException('Invalid cursor');
  }
  return { take, cursor: cursor || undefined };
}

export interface ListPage<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}

/** Given take+1 fetched rows, trim to a page and compute the next cursor. */
export function toListPage<T extends { id: string }>(
  rows: T[],
  take: number,
  total: number,
): ListPage<T> {
  const hasMore = rows.length > take;
  const items = hasMore ? rows.slice(0, take) : rows;
  return {
    items,
    total,
    nextCursor: hasMore ? items[items.length - 1].id : null,
  };
}

/** Writes paging + no-store headers and returns the plain array body. */
export function sendListPage<T>(
  res: Pick<Response, 'setHeader'>,
  page: ListPage<T>,
): T[] {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Total-Count', String(page.total));
  if (page.nextCursor) res.setHeader('X-Next-Cursor', page.nextCursor);
  return page.items;
}
