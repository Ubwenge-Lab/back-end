// backend/src/notifications/notifications.controller.ts

import {
  Controller,
  Get,
  Put,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  Delete,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  parseListPageParams,
  sendListPage,
} from '../common/utils/pagination';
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
  @ApiQuery({
    name: 'limit',
    required: false,
    description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}). The body stays a plain array, newest first; X-Total-Count and X-Next-Cursor response headers describe the rest.`,
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Value of the previous response X-Next-Cursor header',
  })
  async getNotifications(
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
    @Query('userType')
    userType:
      | 'patient'
      | 'pharmacy'
      | 'doctor'
      | 'hospital_admin'
      | 'nurse'
      | 'receptionist'
      | 'admin',
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const page = parseListPageParams(limit, cursor);
    return sendListPage(
      res,
      await this.notificationsService.findByUser(req.user.sub, userType, page),
    );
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
