import { Module } from '@nestjs/common';
import { GrowthCleanupService } from './growth-cleanup.service';

@Module({ providers: [GrowthCleanupService] })
export class MaintenanceModule {}
