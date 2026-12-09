import { Module } from '@nestjs/common';
import { InventoryService } from './inventory.service';
import { InventoryController } from './inventory.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { InventoryListener } from './inventory.listener';
import { NotificationsModule } from '../notifications/notifications.module';
import { InventoryCronService } from './inventory-cron.service';

@Module({
  imports: [PrismaModule, NotificationsModule],
  providers: [InventoryService, InventoryListener, InventoryCronService],
  controllers: [InventoryController],
  exports: [InventoryService, InventoryCronService],
})
export class InventoryModule {}
