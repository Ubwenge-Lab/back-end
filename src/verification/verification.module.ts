import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { DOCUMENT_STORAGE } from './storage/document-storage';
import { R2DocumentStorage } from './storage/r2-document-storage';
import { VerificationController } from './verification.controller';
import { VerificationService } from './verification.service';

/**
 * Document verification (Phase 0). Storage is bound behind the DOCUMENT_STORAGE token so the
 * provider can be swapped (R2 now, an in-country server later) without touching callers.
 */
@Module({
  imports: [AuditModule],
  controllers: [VerificationController],
  providers: [
    { provide: DOCUMENT_STORAGE, useFactory: () => new R2DocumentStorage() },
    VerificationService,
  ],
  exports: [DOCUMENT_STORAGE, VerificationService],
})
export class VerificationModule {}
