// backend/src/prescriptions/prescriptions.module.ts

import { Module, forwardRef } from '@nestjs/common';
import { PrescriptionsService } from './prescriptions.service';
import { PrescriptionsController } from './prescriptions.controller';
import { PrescriptionRequestsController } from './prescription-requests.controller';
import { PrescriptionRequestsService } from './prescription-requests.service';
import { PatientsModule } from '../patients/patients.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { MedicationsModule } from '../medications/medications.module';
import { StaffModule } from '../staff/staff.module';
import { OrdersModule } from '../orders/orders.module';
import { HospitalsModule } from '../hospitals/hospitals.module';
import { TriangulationModule } from '../triangulation/triangulation.module';

@Module({
  imports: [
    PatientsModule,
    NotificationsModule,
    MedicationsModule,
    StaffModule,
    forwardRef(() => OrdersModule),
    forwardRef(() => HospitalsModule),
    TriangulationModule,
  ],
  controllers: [PrescriptionsController, PrescriptionRequestsController],
  providers: [PrescriptionsService, PrescriptionRequestsService],
  exports: [PrescriptionsService],
})
export class PrescriptionsModule {}
