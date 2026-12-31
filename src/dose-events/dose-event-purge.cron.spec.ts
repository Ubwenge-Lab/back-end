import { Prisma } from '@prisma/client';
import {
  DoseEventPurgeCron,
  DOSE_EVENT_PURGE_BATCH,
  doseEventPurgeEnabled,
  doseEventRetentionDays,
} from './dose-event-purge.cron';
import * as sf from '../observability/silent-failure';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-31T03:30:00Z');

function build(findPages: any[][] | Error) {
  const findMany = jest.fn();
  if (findPages instanceof Error) findMany.mockRejectedValue(findPages);
  else findPages.forEach((p) => findMany.mockResolvedValueOnce(p));
  findMany.mockResolvedValue([]);
  const deleteMany = jest.fn().mockImplementation(({ where }) => Promise.resolve({ count: where.id.in.length }));
  const prisma: any = { doseEvent: { findMany, deleteMany } };
  return { cron: new DoseEventPurgeCron(prisma), findMany, deleteMany };
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id${i}` }));

describe('DoseEventPurgeCron', () => {
  let report: jest.SpyInstance;
  beforeEach(() => {
    delete process.env.DOSE_EVENT_RETENTION_DAYS;
    report = jest.spyOn(sf, 'reportSilentFailure').mockReturnValue(true);
  });
  afterEach(() => jest.restoreAllMocks());

  it('uses a 365 day cutoff on scheduledAt by default', async () => {
    const { cron, findMany } = build([[]]);
    await cron.run(NOW);
    const lt = findMany.mock.calls[0][0].where.scheduledAt.lt as Date;
    expect(lt.getTime()).toBe(NOW.getTime() - 365 * DAY);
  });

  it('honours DOSE_EVENT_RETENTION_DAYS and rejects values below 30', () => {
    expect(doseEventRetentionDays({ DOSE_EVENT_RETENTION_DAYS: '90' } as any)).toBe(90);
    expect(doseEventRetentionDays({ DOSE_EVENT_RETENTION_DAYS: '29' } as any)).toBe(365);
    expect(doseEventRetentionDays({ DOSE_EVENT_RETENTION_DAYS: '0' } as any)).toBe(365);
    expect(doseEventRetentionDays({ DOSE_EVENT_RETENTION_DAYS: 'abc' } as any)).toBe(365);
    expect(doseEventRetentionDays({ DOSE_EVENT_RETENTION_DAYS: '30' } as any)).toBe(30);
    expect(doseEventRetentionDays({} as any)).toBe(365);
  });

  it('kill switch', () => {
    expect(doseEventPurgeEnabled({} as any)).toBe(true);
    expect(doseEventPurgeEnabled({ DOSE_EVENT_PURGE_ENABLED: 'false' } as any)).toBe(false);
  });

  it('deletes in batches until a short page', async () => {
    const { cron, deleteMany, findMany } = build([ids(DOSE_EVENT_PURGE_BATCH), ids(DOSE_EVENT_PURGE_BATCH), ids(10)]);
    const r = await cron.run(NOW);
    expect(r.deleted).toBe(2 * DOSE_EVENT_PURGE_BATCH + 10);
    expect(deleteMany).toHaveBeenCalledTimes(3);
    expect(findMany.mock.calls[0][0].take).toBe(DOSE_EVENT_PURGE_BATCH);
    expect(report).not.toHaveBeenCalled();
  });

  it('is a no-op with nothing old', async () => {
    const { cron, deleteMany } = build([[]]);
    expect((await cron.run(NOW)).deleted).toBe(0);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('is a quiet no-op when the table is missing', async () => {
    const err = new Prisma.PrismaClientKnownRequestError('missing', { code: 'P2021', clientVersion: 'x' });
    const { cron } = build(err);
    await expect(cron.run(NOW)).resolves.toEqual({ deleted: 0 });
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a failure once, keeps the partial count, never throws', async () => {
    const { cron, findMany } = build([ids(DOSE_EVENT_PURGE_BATCH)]);
    findMany.mockReset();
    findMany.mockResolvedValueOnce(ids(DOSE_EVENT_PURGE_BATCH)).mockRejectedValue(new Error('db down'));
    const r = await cron.run(NOW);
    expect(r.deleted).toBe(DOSE_EVENT_PURGE_BATCH);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toBe('job');
    expect(report.mock.calls[0][1]).toBe('dose-event-purge');
  });

  it('handleCron never throws and skips the database when disabled', async () => {
    const { cron, findMany } = build(new Error('boom'));
    await expect(cron.handleCron()).resolves.toBeUndefined();
    process.env.DOSE_EVENT_PURGE_ENABLED = 'false';
    findMany.mockClear();
    await cron.handleCron();
    delete process.env.DOSE_EVENT_PURGE_ENABLED;
    expect(findMany).not.toHaveBeenCalled();
  });
});
