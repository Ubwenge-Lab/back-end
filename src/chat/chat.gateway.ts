import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { isOriginAllowed, socketCorsOptions } from '../common/cors.config';
import { Logger, HttpException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ChatService } from './chat.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '@prisma/client';
import { PrincipalValidator } from '../auth/principal-validator.service';
import { reportSilentFailure } from '../observability/silent-failure';

export const CHAT_RATE_MAX = 20;
export const CHAT_RATE_WINDOW_MS = 10_000;

@WebSocketGateway({
  cors: socketCorsOptions(),
  namespace: '/chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;
  
  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private readonly chatService: ChatService,
    private readonly jwtService: JwtService,
    private readonly notificationsService: NotificationsService,
    private readonly principalValidator: PrincipalValidator,
  ) {}

  /**
   * Authenticate the WebSocket connection using JWT
   */
  async handleConnection(client: Socket) {
    try {
      // A browser page on a foreign origin may not open this socket (the
      // WebSocket transport is not covered by CORS). No Origin = mobile app.
      if (!isOriginAllowed(client.handshake.headers?.origin)) {
        throw new Error('Origin not allowed');
      }
      // Extract token from standard auth payload or headers
      const token = 
        client.handshake.auth?.token || 
        client.handshake.headers?.authorization?.split(' ')[1];
        
      if (!token) {
        throw new Error('No authentication token provided');
      }
      
      // Verify token (uses your existing JWT setup)
      const decoded = this.jwtService.verify(token, { 
        secret: process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET 
      });
      
      // Same live checks as the HTTP strategies: active user, matching
      // tokenVersion, active staff/branch (Daybreak H). A deactivated or
      // revoked account must not open or keep a socket.
      await this.principalValidator.validate(decoded.sub, decoded.tv, {
        checkVersion: true,
        sessionId: decoded.sid,
      });

      // Attach the userId to the socket client for future requests
      client.data.userId = decoded.sub;
      client.data.tokenVersion = decoded.tv;
      client.data.sessionId = decoded.sid;
      this.logger.log(`User ${decoded.sub} connected to chat socket`);
    } catch (error) {
      this.logger.error(`WebSocket auth failed: ${error.message}`);
      client.disconnect();
    }
  }

  /**
   * Re-check the principal on every event: sockets are long-lived, so a
   * connect-time check alone would let a user deactivated mid-session keep
   * reading and sending. Disconnects the socket on failure.
   */
  private async assertPrincipalStillValid(client: Socket) {
    try {
      await this.principalValidator.validate(
        client.data.userId,
        client.data.tokenVersion,
        { checkVersion: true, sessionId: client.data.sessionId },
      );
    } catch {
      client.disconnect();
      throw new Error('Session is no longer valid');
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`User ${client.data.userId} disconnected`);
  }

  /**
   * Securely join an appointment's chat room
   */
  @SubscribeMessage('join_room')
  async handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody('appointmentId') appointmentId: string,
  ) {
    try {
      await this.assertPrincipalStillValid(client);
      const userId = client.data.userId;
      
      // Strict validation: Does this user belong to this valid appointment?
      await this.chatService.validateChatAccess(userId, appointmentId);
      
      client.join(appointmentId);
      this.logger.log(`User ${userId} joined room ${appointmentId}`);
      
      return { status: 'success', message: 'Joined room successfully' };
    } catch (error) {
      return this.errorAck(error);
    }
  }

  /** Turn any error into a stable `{status:'error', code, message}` ack. */
  private errorAck(error: any) {
    const res = error instanceof HttpException ? error.getResponse() : null;
    const code =
      (res && typeof res === 'object' && (res as any).code) ||
      (error instanceof ForbiddenException ? 'FORBIDDEN' : error instanceof NotFoundException ? 'NOT_FOUND' : 'ERROR');
    const message =
      (res && typeof res === 'object' && typeof (res as any).message === 'string' && (res as any).message) ||
      error?.message ||
      'Error';
    return { status: 'error' as const, code, message };
  }

  /** Sliding window per socket: CHAT_RATE_MAX messages per CHAT_RATE_WINDOW_MS. */
  private socketRateLimited(client: Socket): boolean {
    const now = Date.now();
    const hits: number[] = (client.data.sendHits ?? []).filter((t: number) => now - t < CHAT_RATE_WINDOW_MS);
    if (hits.length >= CHAT_RATE_MAX) {
      client.data.sendHits = hits;
      return true;
    }
    hits.push(now);
    client.data.sendHits = hits;
    return false;
  }

  /**
   * Shared by the socket and REST send paths: store (idempotently), emit to
   * the room and, when the receiver is not in the room, send at most one
   * notification per appointment per 5 minutes (no message text in it).
   */
  async dispatchMessage(userId: string, appointmentId: string, content: unknown, clientMessageId?: unknown) {
    const { message, receiverId, created } = await this.chatService.sendMessage(
      userId,
      appointmentId,
      content,
      clientMessageId,
    );
    if (!created) return { message, created };

    this.server?.to(appointmentId).emit('receive_message', message);

    try {
      const socketsInRoom = (await this.server?.in(appointmentId).fetchSockets()) ?? [];
      const receiverOnline = socketsInRoom.some((sock) => sock.data?.userId === receiverId);
      if (!receiverOnline && (await this.chatService.claimNotificationSlot(message.id, appointmentId, receiverId))) {
        await this.notificationsService.create({
          userId: receiverId,
          type: NotificationType.NEW_CHAT_MESSAGE,
          title: 'New message',
          message: 'New message about your appointment',
          appointmentId,
        });
      }
    } catch (err) {
      this.logger.warn(`Chat notification skipped: ${(err as Error).name}`);
      reportSilentFailure('notification', 'chat', err);
    }
    return { message, created };
  }

  /** Tell the room the other side's messages were read. */
  emitMessagesRead(appointmentId: string, readerId: string, readAt: Date, count: number) {
    if (count > 0) {
      this.server?.to(appointmentId).emit('messages-read', { appointmentId, readerId, readAt, count });
    }
  }

  /**
   * Receive, save, and broadcast a new message. Any sender id in the payload
   * is ignored: the sender is the authenticated socket principal.
   */
  @SubscribeMessage('send_message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { appointmentId: string; content: string; clientMessageId?: string },
  ) {
    try {
      await this.assertPrincipalStillValid(client);
      if (this.socketRateLimited(client)) {
        const ack = {
          status: 'error' as const,
          code: 'RATE_LIMITED',
          message: `Too many messages; max ${CHAT_RATE_MAX} per ${CHAT_RATE_WINDOW_MS / 1000} seconds`,
        };
        client.emit('chat_error', ack);
        return ack;
      }
      const { message } = await this.dispatchMessage(
        client.data.userId,
        payload?.appointmentId,
        payload?.content,
        payload?.clientMessageId,
      );
      return { status: 'success', data: message };
    } catch (error) {
      const ack = this.errorAck(error);
      client.emit('chat_error', ack);
      return ack;
    }
  }
}
