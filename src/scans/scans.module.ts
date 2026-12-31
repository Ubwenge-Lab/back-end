import { Module } from '@nestjs/common';
import { PrescriptionsModule } from '../prescriptions/prescriptions.module';
import { ScansController } from './scans.controller';
import { ScansService } from './scans.service';
import { ScanStorageService } from './scan-storage.service';

@Module({
  imports: [PrescriptionsModule],
  controllers: [ScansController],
  providers: [ScansService, ScanStorageService],
  exports: [ScansService, ScanStorageService],
})
export class ScansModule {}
