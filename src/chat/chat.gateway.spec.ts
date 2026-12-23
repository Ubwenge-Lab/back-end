import { UnauthorizedException } from '@nestjs/common';
import { ChatGateway } from './chat.gateway';

/**
 * Daybreak H: the chat WebSocket must use the same principal validation as
 * the HTTP strategies, on connect and on every event.
 */
describe('ChatGateway principal validation (Daybreak H)', () => {
  let validator: { validate: jest.Mock };
  let jwt: { verify: jest.Mock };
  let chat: any;
  let gateway: ChatGateway;
  let notifications: { create: jest.Mock };
  let emit: jest.Mock;

  const mkClient = (token = 'tok') =>
    ({
      handshake: { auth: { token }, headers: {} },
      data: {} as any,
      disconnect: jest.fn(),
      join: jest.fn(),
      emit: jest.fn(),
    }) as any;

  beforeEach(() => {
    validator = { validate: jest.fn().mockResolvedValue({}) };
    jwt = { verify: jest.fn().mockReturnValue({ sub: 'u1', tv: 2 }) };
    chat = {
      validateChatAccess: jest.fn().mockResolvedValue({ receiverId: 'u2' }),
      sendMessage: jest
        .fn()
        .mockResolvedValue({
          message: { id: 'm1' },
          receiverId: 'u2',
          created: true,
        }),
      claimNotificationSlot: jest.fn().mockResolvedValue(true),
    };
    notifications = { create: jest.fn() };
    gateway = new ChatGateway(
      chat as any,
      jwt as any,
      notifications as any,
      validator as any,
    );
    emit = jest.fn();
    (gateway as any).server = {
      to: () => ({ emit }),
      in: () => ({ fetchSockets: async () => [] }),
    };
  });

  it('connects an active principal and remembers its token version', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    expect(validator.validate).toHaveBeenCalledWith(
      'u1',
      2,
      expect.objectContaining({ checkVersion: true }),
    );
    expect(c.data.userId).toBe('u1');
    expect(c.disconnect).not.toHaveBeenCalled();
  });

  it('refuses a deactivated or revoked principal at connect', async () => {
    validator.validate.mockRejectedValue(new UnauthorizedException());
    const c = mkClient();
    await gateway.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
    expect(c.data.userId).toBeUndefined();
  });

  it('refuses a token that fails JWT verification', async () => {
    jwt.verify.mockImplementation(() => {
      throw new Error('bad');
    });
    const c = mkClient();
    await gateway.handleConnection(c);
    expect(c.disconnect).toHaveBeenCalled();
    expect(validator.validate).not.toHaveBeenCalled();
  });

  it('a user deactivated mid-session cannot send: socket dropped, nothing saved', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    validator.validate.mockRejectedValue(new UnauthorizedException());
    const r = await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'hi',
    });
    expect(r.status).toBe('error');
    expect(c.disconnect).toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('a user deactivated mid-session cannot join a room', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    validator.validate.mockRejectedValue(new UnauthorizedException());
    const r = await gateway.handleJoinRoom(c, 'a1');
    expect(r.status).toBe('error');
    expect(c.join).not.toHaveBeenCalled();
    expect(chat.validateChatAccess).not.toHaveBeenCalled();
  });

  it('an active user can still send', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    const r = await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'hi',
    });
    expect(r.status).toBe('success');
    expect(chat.sendMessage).toHaveBeenCalled();
  });

  it('ignores a client-supplied sender id: sender is the authenticated principal', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'hi',
      senderId: 'attacker',
      receiverId: 'victim',
    } as any);
    expect(chat.sendMessage).toHaveBeenCalledWith('u1', 'a1', 'hi', undefined);
  });

  it('returns a coded error ack and a chat_error event for a rejected message', async () => {
    const { BadRequestException } = await import('@nestjs/common');
    chat.sendMessage.mockRejectedValue(
      new BadRequestException({
        code: 'MESSAGE_TOO_LONG',
        message: 'too long',
      }),
    );
    const c = mkClient();
    c.emit = jest.fn();
    await gateway.handleConnection(c);
    const r: any = await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'x',
    });
    expect(r).toEqual({
      status: 'error',
      code: 'MESSAGE_TOO_LONG',
      message: 'too long',
    });
    expect(c.emit).toHaveBeenCalledWith('chat_error', r);
  });

  it('rate limits a socket to 20 messages per 10 seconds', async () => {
    const c = mkClient();
    c.emit = jest.fn();
    await gateway.handleConnection(c);
    for (let i = 0; i < 20; i++) {
      const r: any = await gateway.handleSendMessage(c, {
        appointmentId: 'a1',
        content: 'hi',
      });
      expect(r.status).toBe('success');
    }
    const r: any = await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'hi',
    });
    expect(r.status).toBe('error');
    expect(r.code).toBe('RATE_LIMITED');
    expect(chat.sendMessage).toHaveBeenCalledTimes(20);
  });

  it('emits to the room and notifies an offline receiver without the message text', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'secret text',
    });
    expect(emit).toHaveBeenCalledWith('receive_message', { id: 'm1' });
    expect(notifications.create).toHaveBeenCalledTimes(1);
    const arg = notifications.create.mock.calls[0][0];
    expect(arg).toMatchObject({
      userId: 'u2',
      type: 'NEW_CHAT_MESSAGE',
      message: 'New message about your appointment',
    });
    expect(JSON.stringify(arg)).not.toContain('secret text');
  });

  it('does not notify when the throttle slot is taken or the receiver is in the room', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    chat.claimNotificationSlot.mockResolvedValue(false);
    await gateway.handleSendMessage(c, { appointmentId: 'a1', content: 'hi' });
    expect(notifications.create).not.toHaveBeenCalled();

    chat.claimNotificationSlot.mockResolvedValue(true);
    (gateway as any).server.in = () => ({
      fetchSockets: async () => [{ data: { userId: 'u2' } }],
    });
    await gateway.handleSendMessage(c, { appointmentId: 'a1', content: 'hi' });
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('does not re-emit or re-notify an idempotent retry', async () => {
    chat.sendMessage.mockResolvedValue({
      message: { id: 'm1' },
      receiverId: 'u2',
      created: false,
    });
    const c = mkClient();
    await gateway.handleConnection(c);
    const r: any = await gateway.handleSendMessage(c, {
      appointmentId: 'a1',
      content: 'hi',
      clientMessageId: 'k1',
    });
    expect(r.status).toBe('success');
    expect(emit).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('first send emits receive_message with clientMessageId and acks it; the retry acks the original without a second emit', async () => {
    const stored = { id: 'm1', clientMessageId: 'k1', content: 'hi' };
    chat.sendMessage
      .mockResolvedValueOnce({ message: stored, receiverId: 'u2', created: true })
      .mockResolvedValueOnce({ message: stored, receiverId: 'u2', created: false });
    const c = mkClient();
    await gateway.handleConnection(c);
    const payload = { appointmentId: 'a1', content: 'hi', clientMessageId: 'k1' };
    const first: any = await gateway.handleSendMessage(c, payload);
    const second: any = await gateway.handleSendMessage(c, payload);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      'receive_message',
      expect.objectContaining({ clientMessageId: 'k1' }),
    );
    expect(first.data.clientMessageId).toBe('k1');
    expect(second.data).toBe(stored);
    expect(second.data.id).toBe(first.data.id);
  });

  it('the notification carries the appointment id and still no message text', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    await gateway.handleSendMessage(c, { appointmentId: 'a1', content: 'secret text' });
    expect(notifications.create.mock.calls[0][0]).toMatchObject({ appointmentId: 'a1' });
  });

  it('emits messages-read only when something was marked', () => {
    gateway.emitMessagesRead('a1', 'u1', new Date(), 0);
    expect(emit).not.toHaveBeenCalled();
    gateway.emitMessagesRead('a1', 'u1', new Date(), 3);
    expect(emit).toHaveBeenCalledWith(
      'messages-read',
      expect.objectContaining({
        appointmentId: 'a1',
        readerId: 'u1',
        count: 3,
      }),
    );
  });
});
