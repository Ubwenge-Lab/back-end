import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { DOCUMENT_STORAGE } from './storage/document-storage';
import { R2DocumentStorage } from './storage/r2-document-storage';
import { VerificationController } from './verification.controller';
import { VerificationExpiryCron } from './verification-expiry.cron';
import { VerificationReviewService } from './verification-review.service';
import { VerificationService } from './verification.service';
import { SignupDocumentsService } from './signup-documents.service';

/**
 * Document verification (Phase 0). Storage is bound behind the DOCUMENT_STORAGE token so the
 * provider can be swapped (R2 now, an in-country server later) without touching callers.
 * The SUPER_ADMIN review routes live in SuperAdminModule (they also need SuperAdminService).
 */
@Module({
  imports: [AuditModule, NotificationsModule],
  controllers: [VerificationController],
  providers: [
    { provide: DOCUMENT_STORAGE, useFactory: () => new R2DocumentStorage() },
    VerificationService,
    SignupDocumentsService,
    VerificationReviewService,
    VerificationExpiryCron,
  ],
  exports: [DOCUMENT_STORAGE, VerificationService, SignupDocumentsService, VerificationReviewService],
})
export class VerificationModule {}
