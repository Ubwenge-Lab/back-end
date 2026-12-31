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
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrincipalValidator } from '../auth/principal-validator.service';

/**
 * Live notifications. The handshake MUST carry the same access token the HTTP
 * API uses (`io(url, { auth: { token } })`, or `Authorization: Bearer ...`, or
 * `?token=`). The token gets the same checks as the HTTP JWT strategy (signature,
 * expiry, active principal, tokenVersion). An authenticated socket is placed
 * in its OWN user room only; a client-supplied userId can never widen that.
 */
@WebSocketGateway({
  cors: socketCorsOptions(),
  namespace: 'notifications',
})
export class NotificationsGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private logger: Logger = new Logger('NotificationsGateway');

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly principalValidator: PrincipalValidator,
  ) {}

  private extractToken(client: Socket): string | undefined {
    const fromAuth = client.handshake.auth?.token;
    if (typeof fromAuth === 'string' && fromAuth) return fromAuth;
    const header = client.handshake.headers?.authorization;
    if (typeof header === 'string' && /^Bearer\s+\S+/i.test(header)) {
      return header.split(/\s+/)[1];
    }
    const fromQuery = client.handshake.query?.token;
    if (typeof fromQuery === 'string' && fromQuery) return fromQuery;
    return undefined;
  }

  async handleConnection(client: Socket) {
    try {
      if (!isOriginAllowed(client.handshake.headers?.origin)) {
        throw new Error('Origin not allowed');
      }
      const token = this.extractToken(client);
      if (!token) throw new Error('No authentication token provided');

      const decoded = this.jwtService.verify(token, {
        secret: this.configService.get<string>('JWT_SECRET'),
      });
      // Same live checks as the HTTP strategy: active user, matching
      // tokenVersion, active staff/branch.
      await this.principalValidator.validate(decoded.sub, decoded.tv, {
        checkVersion: true,
        sessionId: decoded.sid,
      });

      client.data.userId = decoded.sub;
      client.data.tokenVersion = decoded.tv;
      client.data.sessionId = decoded.sid;
      client.join(`user_${decoded.sub}`);
      this.logger.log(`Client connected: ${client.id} (user ${decoded.sub})`);
    } catch (error) {
      this.logger.warn(
        `Notifications socket rejected (${client.id}): ${(error as Error).message}`,
      );
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  /**
   * Kept for backward compatibility with clients that emit it after connecting.
   * The socket is already in its own room; any other userId is refused.
   */
  @SubscribeMessage('subscribeToUser')
  async handleSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() userId?: string,
  ) {
    const ownId: string | undefined = client.data?.userId;
    if (!ownId) {
      client.disconnect(true);
      return { event: 'error', data: 'Unauthorized' };
    }
    if (userId && userId !== ownId) {
      this.logger.warn(
        `Client ${client.id} (user ${ownId}) tried to subscribe to user_${userId}`,
      );
      return { event: 'error', data: 'Forbidden' };
    }
    // Sockets are long-lived: re-check the principal (revoked / deactivated).
    try {
      await this.principalValidator.validate(ownId, client.data.tokenVersion, {
        checkVersion: true,
        sessionId: client.data.sessionId,
      });
    } catch {
      client.disconnect(true);
      return { event: 'error', data: 'Unauthorized' };
    }
    client.join(`user_${ownId}`);
    return { event: 'subscribed', data: ownId };
  }

  /** Drop every live socket of a user (session revoked). */
  disconnectUser(userId: string) {
    this.server?.in(`user_${userId}`).disconnectSockets(true);
  }

  /** Transient push (not stored). Used for values that must never be persisted, e.g. consent codes. */
  sendEventToUser(userId: string, event: string, payload: unknown): boolean {
    if (!this.server) return false;
    this.server.to(`user_${userId}`).emit(event, payload);
    return true;
  }

  sendNotificationToUser(userId: string, notification: any) {
    if (this.server) {
      this.server.to(`user_${userId}`).emit('newNotification', notification);
    } else {
      this.logger.warn(
        `WebSocket server not initialized; cannot send real-time notification to user_${userId}`,
      );
    }
  }
}
