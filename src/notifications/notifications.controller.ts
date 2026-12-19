// backend/src/notifications/notifications.controller.ts

import {
  Controller,
  Get,
  Put,
  Param,
  Query,
  UseGuards,
  Req,
  Delete,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';

@ApiTags('Notifications')
@Controller('notifications')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class NotificationsController {
  constructor(private notificationsService: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'Get user notifications' })
  getNotifications(
    @Req() req: any,
    @Query('userType')
    userType:
      | 'patient'
      | 'pharmacy'
      | 'doctor'
      | 'hospital_admin'
      | 'nurse'
      | 'receptionist'
      | 'admin',
  ) {
    return this.notificationsService.findByUser(req.user.sub, userType);
  }

  @Put(':id/read')
  @ApiOperation({ summary: 'Mark notification as read' })
  markAsRead(@Param('id') id: string, @Req() req: any) {
    return this.notificationsService.markAsRead(id, req.user.sub);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete one of your notifications' })
  deleteNotification(@Param('id') id: string, @Req() req: any) {
    return this.notificationsService.remove(id, req.user.sub);
  }

  @Put('read-all')
  @ApiOperation({ summary: 'Mark all notifications as read' })
  markAllAsRead(
    @Req() req: any,
    @Query('userType')
    userType:
      | 'patient'
      | 'pharmacy'
      | 'doctor'
      | 'hospital_admin'
      | 'nurse'
      | 'receptionist'
      | 'admin',
  ) {
    return this.notificationsService.markAllAsRead(req.user.sub, userType);
  }
}
