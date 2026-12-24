import { Module } from '@nestjs/common';
import { DOCUMENT_STORAGE } from './storage/document-storage';
import { R2DocumentStorage } from './storage/r2-document-storage';

/**
 * Document verification (Phase 0). Storage is bound behind the DOCUMENT_STORAGE token so the
 * provider can be swapped (R2 now, an in-country server later) without touching callers.
 */
@Module({
  providers: [{ provide: DOCUMENT_STORAGE, useFactory: () => new R2DocumentStorage() }],
  exports: [DOCUMENT_STORAGE],
})
export class VerificationModule {}
