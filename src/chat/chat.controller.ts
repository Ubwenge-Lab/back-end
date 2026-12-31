import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { SendChatMessageDto } from './dto/send-chat-message.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '../common/constants/role.enum';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
  ApiHeader,
} from '@nestjs/swagger';

@ApiTags('Chat')
@Controller('chat')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

  @Get('threads')
  @Roles(Role.PATIENT, Role.DOCTOR)
  @ApiOperation({
    summary:
      'Chat thread list (own appointments only): other party, last message preview, unread count, closed state. Read-only: marks nothing read.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Default 50, max 100',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'nextCursor from the previous page',
  })
  getThreads(
    @Req() req: any,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.chatService.listThreads(req.user.sub, limit, cursor);
  }

  @Get('unread-count')
  @Roles(Role.PATIENT, Role.DOCTOR)
  @ApiOperation({
    summary:
      'Unread chat messages per appointment for the signed-in user, plus a total',
  })
  getUnreadCount(@Req() req: any) {
    return this.chatService.getUnreadCounts(req.user.sub);
  }

  @Get(':appointmentId/history')
  @Roles(Role.PATIENT, Role.DOCTOR)
  @ApiOperation({
    summary:
      "Get chat history for an appointment; marks the other party's messages as read",
  })
  @ApiParam({
    name: 'appointmentId',
    description: 'The UUID of the appointment',
  })
  async getHistory(
    @Param('appointmentId') appointmentId: string,
    @Req() req: any,
  ) {
    const { messages, markedRead, readAt, readerId } =
      await this.chatService.getChatHistoryWithReceipt(
        req.user.sub,
        appointmentId,
      );
    this.chatGateway.emitMessagesRead(
      appointmentId,
      readerId,
      readAt,
      markedRead,
    );
    return messages;
  }

  @Post(':appointmentId/messages')
  @HttpCode(201)
  @Roles(Role.PATIENT, Role.DOCTOR)
  @Throttle({ default: { limit: 20, ttl: 10000 } })
  @ApiOperation({
    summary:
      'Send a chat message (REST fallback for the socket); idempotent with Idempotency-Key or clientMessageId',
  })
  @ApiParam({ name: 'appointmentId', description: 'The id of the appointment' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Retry-safe key, 1-100 chars [A-Za-z0-9._:-]',
  })
  async sendMessage(
    @Param('appointmentId') appointmentId: string,
    @Body() dto: SendChatMessageDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: any,
  ) {
    const { message } = await this.chatGateway.dispatchMessage(
      req.user.sub,
      appointmentId,
      dto.content,
      idempotencyKey || dto.clientMessageId,
    );
    return message;
  }
}
