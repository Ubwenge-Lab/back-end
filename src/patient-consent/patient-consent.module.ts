import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { PatientConsentService } from './patient-consent.service';

@Module({
  imports: [PrismaModule, AuditModule, NotificationsModule],
  providers: [PatientConsentService],
  exports: [PatientConsentService],
})
export class PatientConsentModule {}
