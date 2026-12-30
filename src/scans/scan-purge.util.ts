import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ScanStorageService } from './scan-storage.service';
import { reportSilentFailure } from '../observability/silent-failure';

export const SCAN_PURGE_BATCH = 200;

/**
 * Removes stored objects for scan rows that are already soft-deleted, and hard-deletes
 * a row only after its object is gone (S3 DeleteObject is idempotent, so a missing
 * object counts as gone). A failing object leaves its row soft-deleted with its key,
 * so the daily maintenance job can retry. Never throws; logs counts and error names only.
 */
export async function purgeScanObjects(
  prisma: Pick<PrismaService, 'prescriptionScan'>,
  storage: Pick<ScanStorageService, 'remove'>,
  scans: { id: string; objectKey: string }[],
  logger: Logger,
): Promise<{ removed: number; failed: number }> {
  let removed = 0;
  let failed = 0;
  let lastError: unknown;
  const errorNames = new Set<string>();
  for (const scan of scans) {
    try {
      await storage.remove(scan.objectKey);
      await prisma.prescriptionScan.deleteMany({ where: { id: scan.id } });
      removed++;
    } catch (e) {
      failed++;
      lastError = e;
      errorNames.add((e as Error)?.name ?? 'Error');
    }
  }
  if (failed > 0) {
    logger.warn(
      `scan purge: ${removed} removed, ${failed} failed (retry by maintenance job): ${[...errorNames].join(',')}`,
    );
  }
  // One report per purge run with the count (objects stay soft-deleted and are retried by the daily job).
  if (failed > 0) reportSilentFailure('storage', 'scan-purge', lastError, { count: failed });
  return { removed, failed };
}
