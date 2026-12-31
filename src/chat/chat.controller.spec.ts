import { ChatController } from './chat.controller';

describe('ChatController', () => {
  const chat = {
    getChatHistoryWithReceipt: jest.fn(),
    getUnreadCounts: jest.fn(),
    listThreads: jest.fn(),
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

  it('threads is scoped to the token user, never a client-supplied id', async () => {
    chat.listThreads.mockResolvedValue({ items: [], nextCursor: null });
    await controller.getThreads(req, '10', 'c1');
    expect(chat.listThreads).toHaveBeenCalledWith('u1', '10', 'c1');
    expect(chat.getChatHistoryWithReceipt).not.toHaveBeenCalled();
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
