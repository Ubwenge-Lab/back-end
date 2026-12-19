import { UnauthorizedException } from '@nestjs/common';
import { ChatGateway } from './chat.gateway';

/**
 * Daybreak H: the chat WebSocket must use the same principal validation as
 * the HTTP strategies, on connect and on every event.
 */
describe('ChatGateway principal validation (Daybreak H)', () => {
  let validator: { validate: jest.Mock };
  let jwt: { verify: jest.Mock };
  let chat: { validateChatAccess: jest.Mock; saveMessage: jest.Mock };
  let gateway: ChatGateway;

  const mkClient = (token = 'tok') =>
    ({
      handshake: { auth: { token }, headers: {} },
      data: {} as any,
      disconnect: jest.fn(),
      join: jest.fn(),
    }) as any;

  beforeEach(() => {
    validator = { validate: jest.fn().mockResolvedValue({}) };
    jwt = { verify: jest.fn().mockReturnValue({ sub: 'u1', tv: 2 }) };
    chat = {
      validateChatAccess: jest.fn().mockResolvedValue({ receiverId: 'u2' }),
      saveMessage: jest.fn().mockResolvedValue({ id: 'm1' }),
    };
    gateway = new ChatGateway(
      chat as any,
      jwt as any,
      { create: jest.fn() } as any,
      validator as any,
    );
    (gateway as any).server = {
      to: () => ({ emit: jest.fn() }),
      in: () => ({ fetchSockets: async () => [] }),
    };
  });

  it('connects an active principal and remembers its token version', async () => {
    const c = mkClient();
    await gateway.handleConnection(c);
    expect(validator.validate).toHaveBeenCalledWith('u1', 2, expect.objectContaining({ checkVersion: true }));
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
    expect(chat.saveMessage).not.toHaveBeenCalled();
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
    expect(chat.saveMessage).toHaveBeenCalled();
  });
});
