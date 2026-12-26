// backend/src/notifications/notifications.module.ts

import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PrincipalValidator } from '../auth/principal-validator.service';
import { NotificationsService } from './notifications.service';
import { EmailService } from './email.service';
import { NotificationsGateway } from './notifications.gateway';
import { NotificationsController } from './notifications.controller';
import { DeviceTokensService } from './device-tokens.service';
import { PushService } from './push.service';
import { NotificationPrefsService } from './notification-prefs.service';
import { DiscordService } from './discord.service';

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get('JWT_SECRET'),
      }),
    }),
  ],
  controllers: [NotificationsController],
  providers: [NotificationsService, EmailService, NotificationsGateway, DiscordService, PrincipalValidator, DeviceTokensService, PushService, NotificationPrefsService],
  exports: [NotificationsService, EmailService, NotificationsGateway, DiscordService, PushService],
})
export class NotificationsModule { }
