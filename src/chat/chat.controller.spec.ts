import { ChatController } from './chat.controller';

describe('ChatController', () => {
  const chat = {
    getChatHistoryWithReceipt: jest.fn(),
    getUnreadCounts: jest.fn(),
  };
  const gateway = { emitMessagesRead: jest.fn(), dispatchMessage: jest.fn() };
  const controller = new ChatController(chat as any, gateway as any);
  const req = { user: { sub: 'u1' } };

  beforeEach(() => jest.clearAllMocks());

  it('history returns messages and emits messages-read for the signed-in reader', async () => {
    const readAt = new Date();
    chat.getChatHistoryWithReceipt.mockResolvedValue({
      messages: [{ id: 'm' }],
      markedRead: 2,
      readAt,
      readerId: 'u1',
    });
    await expect(controller.getHistory('a1', req)).resolves.toEqual([
      { id: 'm' },
    ]);
    expect(chat.getChatHistoryWithReceipt).toHaveBeenCalledWith('u1', 'a1');
    expect(gateway.emitMessagesRead).toHaveBeenCalledWith(
      'a1',
      'u1',
      readAt,
      2,
    );
  });

  it('unread-count is scoped to the signed-in user', async () => {
    chat.getUnreadCounts.mockResolvedValue({ total: 0, items: [] });
    await controller.getUnreadCount(req);
    expect(chat.getUnreadCounts).toHaveBeenCalledWith('u1');
  });

  it('REST send uses the token user, prefers Idempotency-Key and returns the stored message', async () => {
    gateway.dispatchMessage.mockResolvedValue({
      message: { id: 'm1' },
      created: true,
    });
    const r = await controller.sendMessage(
      'a1',
      { content: 'hi', clientMessageId: 'body' } as any,
      'hdr',
      req,
    );
    expect(r).toEqual({ id: 'm1' });
    expect(gateway.dispatchMessage).toHaveBeenCalledWith(
      'u1',
      'a1',
      'hi',
      'hdr',
    );
  });
});
