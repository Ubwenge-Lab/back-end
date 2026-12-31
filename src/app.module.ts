// backend/src/app.module.ts
// UPDATED VERSION - Added StaffModule + Logging Pipeline + Rate Limiting

import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR, APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from './config/env.validation';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { OtpModule } from './otp/otp.module';
import { UsersModule } from './users/users.module';
import { PatientsModule } from './patients/patients.module';
import { PharmaciesModule } from './pharmacies/pharmacies.module';
import { MedicationsModule } from './medications/medications.module';
import { OrdersModule } from './orders/orders.module';
import { PrescriptionsModule } from './prescriptions/prescriptions.module';
import { PosModule } from './pos/pos.module';
import { LeaveModule } from './leave/leave.module';
import { SystemAdminModule } from './system-admin/system-admin.module';
import { GameDayModule } from './game-day/game-day.module';
import { gameDayEnabled } from './game-day/game-day.config';
import { ProfileModule } from './profile/profile.module';
import { PaymentsModule } from './payments/payments.module';
import { InsuranceModule } from './insurance/insurance.module';
import { NotificationsModule } from './notifications/notifications.module';
import { DoseEventsModule } from './dose-events/dose-events.module';
import { SuperAdminModule } from './super-admin/super-admin.module';
import { UploadModule } from './upload/upload.module';
import { BranchesModule } from './branches/branches.module';
import { StaffModule } from './staff/staff.module'; // NEW
import { AttendanceModule } from './attendance/attendance.module';
import { StockTransfersModule } from './stock-transfers/stock-transfers.module';
import { TriangulationModule } from './triangulation/triangulation.module';
import { LocationModule } from './location/location.module';
import { InvoicesModule } from './invoices/invoices.module';
import { SupportModule } from './support/support.module';
import { HospitalsModule } from './hospitals/hospitals.module';
import { AppointmentsModule } from './appointments/appointments.module';
import { DoctorsModule } from './doctors/doctors.module';
import { AvailabilityModule } from './doctors/availability/availability.module';
import { AvailabilityModule as StockAvailabilityModule } from './availability/availability.module';
import { DocumentsModule } from './documents/documents.module';
import { ClaimsModule } from './claims/claims.module';
import { AnalyticsModule } from './analytics/analytics.module';
import {
  LoggerModule,
  CorrelationIdMiddleware,
  LoggingInterceptor,
} from './logger';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/throttling/app-throttler.guard';
import { RedisThrottlerStorage } from './common/throttling/redis-throttler.storage';
import { throttleDefaults } from './common/throttling/throttle.config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ReportsModule } from './reports/reports.module';
import { PlatformBillingModule } from './platform-billing/platform-billing.module';
import { InpatientBillingModule } from './inpatient-billing/inpatient-billing.module';
import { InpatientModule } from './inpatient/inpatient.module';
import { ReferralsModule } from './referrals/referrals.module';
import { AuditModule } from './audit/audit.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { AuditContextInterceptor } from './audit/audit-context.interceptor';
import { SentryModule } from '@sentry/nestjs/setup';
import { SentryShutdown } from './observability/sentry-shutdown';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { InventoryModule } from './inventory/inventory.module';
import { LabResultsModule } from './lab-results/lab-results.module';
import { NursesModule } from './nurses/nurses.module';
import { ChatModule } from './chat/chat.module';
import { ScansModule } from './scans/scans.module';
import { VerificationModule } from './verification/verification.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate: validateEnv,
    }),
    // Rate limiting: 100 requests/minute per user (valid JWT) or IP by default; login/OTP
    // routes are keyed by IP + account. Counters live in Redis when REDIS_URL is set
    // (fails open to in-memory), otherwise in memory. See docs/SECURITY-NOTES.md.
    ThrottlerModule.forRootAsync({
      useFactory: () => {
        const url = process.env.REDIS_URL?.trim();
        return {
          throttlers: [throttleDefaults()],
          ...(url ? { storage: new RedisThrottlerStorage(url) } : {}),
        };
      },
    }),

    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    LoggerModule,
    PrismaModule,
    HealthModule,
    AuthModule,
    OtpModule,
    UsersModule,
    PatientsModule,
    PharmaciesModule,
    MedicationsModule,
    OrdersModule,
    PrescriptionsModule,
    ScansModule,
    VerificationModule,
    PosModule,
    LeaveModule,
    SystemAdminModule,
    // Training failure triggers: absent unless GAME_DAY_ENABLED=true and not production.
    ...(gameDayEnabled() ? [GameDayModule] : []),
    ProfileModule,
    PaymentsModule,
    InsuranceModule,
    NotificationsModule,
    DoseEventsModule,
    SuperAdminModule,
    UploadModule,
    BranchesModule,
    StaffModule, // NEW
    AttendanceModule,
    StockTransfersModule,
    TriangulationModule,
    LocationModule,
    InvoicesModule,
    SupportModule,
    HospitalsModule,
    AppointmentsModule,
    DoctorsModule,
    AvailabilityModule, // doctor slots (GET /doctors/:id/slots)
    StockAvailabilityModule, // stock × geography (patient search)
    ReportsModule,
    DocumentsModule,
    ClaimsModule,
    AnalyticsModule,
    PlatformBillingModule,
    InpatientBillingModule,
    InpatientModule,
    ReferralsModule,
    AuditModule,
    MaintenanceModule,
    DiagnosticsModule,
    InventoryModule,
    LabResultsModule,
    NursesModule,
    ChatModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    SentryShutdown,
    // Bind TrhrottlerGuard globally to apply rate limiting to all routes
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AuditContextInterceptor,
    },
    // Bind ThrottlerGuard globally to apply rate limiting to all routes
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
