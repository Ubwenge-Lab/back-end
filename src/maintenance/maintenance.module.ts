import { Module } from '@nestjs/common';
import { ScanStorageService } from '../scans/scan-storage.service';
import { GrowthCleanupService } from './growth-cleanup.service';

@Module({ providers: [GrowthCleanupService, ScanStorageService] })
export class MaintenanceModule {}
