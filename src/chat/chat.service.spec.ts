import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ChatService } from './chat.service';

describe('ChatService', () => {
  const prisma: any = {
    appointment: { findUnique: jest.fn(), findMany: jest.fn() },
    chatMessage: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      groupBy: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };
  const service = new ChatService(prisma);
  const appt = (over: any = {}) => ({
    id: 'a1',
    status: 'CONFIRMED',
    date: new Date(),
    patient: { userId: 'pat' },
    doctor: { userId: 'doc' },
    ...over,
  });

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.appointment.findUnique.mockResolvedValue(appt());
  });

  describe('content validation', () => {
    it.each([[''], ['   \n '], [undefined], [42]])('rejects %p', async (v) => {
      await expect(service.sendMessage('pat', 'a1', v)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.chatMessage.create).not.toHaveBeenCalled();
    });

    it('rejects over 2000 chars with MESSAGE_TOO_LONG, accepts exactly 2000, trims', async () => {
      await expect(
        service.sendMessage('pat', 'a1', 'x'.repeat(2001)),
      ).rejects.toMatchObject({
        response: { code: 'MESSAGE_TOO_LONG' },
      });
      prisma.chatMessage.create.mockResolvedValue({ id: 'm' });
      await service.sendMessage('pat', 'a1', `  ${'x'.repeat(2000)}  `);
      expect(
        prisma.chatMessage.create.mock.calls[0][0].data.content,
      ).toHaveLength(2000);
    });

    it('rejects a malformed clientMessageId', async () => {
      await expect(
        service.sendMessage('pat', 'a1', 'hi', 'bad id!'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('sendMessage', () => {
    it('derives sender and receiver from the appointment (patient -> doctor)', async () => {
      prisma.chatMessage.create.mockResolvedValue({ id: 'm' });
      const r = await service.sendMessage('pat', 'a1', 'hi');
      expect(prisma.chatMessage.create.mock.calls[0][0].data).toMatchObject({
        senderId: 'pat',
        receiverId: 'doc',
      });
      expect(r.created).toBe(true);
    });

    it('refuses a user who is not part of the appointment', async () => {
      await expect(
        service.sendMessage('other', 'a1', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.chatMessage.create).not.toHaveBeenCalled();
    });

    it('refuses cancelled, no-show and long-completed chats', async () => {
      for (const status of ['CANCELLED', 'NO_SHOW']) {
        prisma.appointment.findUnique.mockResolvedValue(appt({ status }));
        await expect(
          service.sendMessage('pat', 'a1', 'hi'),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }
      prisma.appointment.findUnique.mockResolvedValue(
        appt({ status: 'COMPLETED', date: new Date(Date.now() - 31 * 864e5) }),
      );
      await expect(
        service.sendMessage('pat', 'a1', 'hi'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('returns the stored message for a retried clientMessageId without creating', async () => {
      prisma.chatMessage.findUnique.mockResolvedValue({
        id: 'm1',
        appointmentId: 'a1',
      });
      const r = await service.sendMessage('pat', 'a1', 'hi', 'k1');
      expect(r).toMatchObject({ created: false, message: { id: 'm1' } });
      expect(prisma.chatMessage.create).not.toHaveBeenCalled();
    });

    it('handles the concurrent-retry unique violation by returning the winner', async () => {
      prisma.chatMessage.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'm1', appointmentId: 'a1' });
      prisma.chatMessage.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
        }),
      );
      const r = await service.sendMessage('pat', 'a1', 'hi', 'k1');
      expect(r).toMatchObject({ created: false, message: { id: 'm1' } });
    });

    it('conflicts when a clientMessageId was used for another appointment', async () => {
      prisma.chatMessage.findUnique.mockResolvedValue({
        id: 'm1',
        appointmentId: 'other',
      });
      await expect(
        service.sendMessage('pat', 'a1', 'hi', 'k1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('read receipts', () => {
    it('marks only messages addressed to the reader, unread ones only', async () => {
      prisma.chatMessage.updateMany.mockResolvedValue({ count: 2 });
      prisma.chatMessage.findMany.mockResolvedValue([]);
      const r = await service.getChatHistoryWithReceipt('pat', 'a1');
      expect(prisma.chatMessage.updateMany.mock.calls[0][0].where).toEqual({
        appointmentId: 'a1',
        receiverId: 'pat',
        isRead: false,
      });
      expect(r.markedRead).toBe(2);
    });

    it('a stranger cannot read or mark anything', async () => {
      await expect(
        service.getChatHistoryWithReceipt('other', 'a1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
      expect(prisma.chatMessage.findMany).not.toHaveBeenCalled();
    });
  });

  describe('unread counts', () => {
    it('is filtered by the signed-in user and totals the items', async () => {
      prisma.chatMessage.groupBy.mockResolvedValue([
        { appointmentId: 'a1', _count: { _all: 2 } },
        { appointmentId: 'a2', _count: { _all: 3 } },
      ]);
      const r = await service.getUnreadCounts('pat');
      expect(prisma.chatMessage.groupBy.mock.calls[0][0].where).toMatchObject({
        receiverId: 'pat',
        isRead: false,
      });
      expect(r).toEqual({
        total: 5,
        items: [
          { appointmentId: 'a1', unread: 2 },
          { appointmentId: 'a2', unread: 3 },
        ],
      });
    });
  });

  describe('notification throttle', () => {
    it('allows one per appointment per 5 minutes', async () => {
      prisma.chatMessage.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 'prev' });
      expect(await service.claimNotificationSlot('m1', 'a1', 'doc')).toBe(true);
      expect(prisma.chatMessage.update).toHaveBeenCalledTimes(1);
      expect(await service.claimNotificationSlot('m2', 'a1', 'doc')).toBe(
        false,
      );
      expect(prisma.chatMessage.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('listThreads', () => {
    const row = (id: string, over: any = {}) => ({
      id,
      status: 'CONFIRMED',
      date: new Date(),
      patient: { userId: 'pat', firstName: 'Pia', lastName: 'Patient' },
      doctor: { userId: 'doc', firstName: 'Dan', lastName: 'Doctor' },
      ...over,
    });

    it('scopes the query to the signed-in user as patient or doctor', async () => {
      prisma.appointment.findMany.mockResolvedValue([]);
      await service.listThreads('pat');
      const where = prisma.appointment.findMany.mock.calls[0][0].where;
      expect(where.AND[0]).toEqual({
        OR: [{ patient: { userId: 'pat' } }, { doctor: { userId: 'pat' } }],
      });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('shows the doctor to patients, the patient to doctors, with unread, last message and no writes', async () => {
      prisma.appointment.findMany.mockResolvedValue([row('a1'), row('a2')]);
      prisma.chatMessage.groupBy.mockResolvedValue([
        { appointmentId: 'a1', _count: { _all: 3 } },
      ]);
      prisma.$queryRaw.mockResolvedValue([
        {
          appointmentId: 'a1',
          senderId: 'doc',
          createdAt: new Date('2026-01-01'),
          preview: 'hello',
        },
      ]);
      const asPatient = await service.listThreads('pat');
      expect(asPatient.items[0]).toMatchObject({
        appointmentId: 'a1',
        otherPartyName: 'Dan Doctor',
        unreadCount: 3,
        lastMessage: { preview: 'hello', mine: false },
        closed: false,
        closedReason: null,
      });
      expect(asPatient.items[1]).toMatchObject({
        lastMessage: null,
        unreadCount: 0,
      });
      const asDoctor = await service.listThreads('doc');
      expect(asDoctor.items[0].otherPartyName).toBe('Pia Patient');
      expect(asDoctor.items[0].lastMessage?.mine).toBe(true);
      expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
      expect(prisma.chatMessage.update).not.toHaveBeenCalled();
      expect(
        prisma.chatMessage.groupBy.mock.calls[0][0].where,
      ).toMatchObject({ receiverId: 'pat', isRead: false });
    });

    it('uses a constant number of queries (no N+1)', async () => {
      prisma.appointment.findMany.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => row(`a${i}`)),
      );
      prisma.chatMessage.groupBy.mockResolvedValue([]);
      prisma.$queryRaw.mockResolvedValue([]);
      await service.listThreads('pat');
      expect(prisma.appointment.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.chatMessage.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('bounds the page: default 50, max 100, nextCursor when more exist', async () => {
      prisma.appointment.findMany.mockResolvedValue([]);
      await service.listThreads('pat');
      expect(prisma.appointment.findMany.mock.calls[0][0].take).toBe(51);
      await service.listThreads('pat', '1000');
      expect(prisma.appointment.findMany.mock.calls[1][0].take).toBe(101);
      await expect(service.listThreads('pat', '0')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      prisma.appointment.findMany.mockResolvedValue([row('a1'), row('a2')]);
      prisma.chatMessage.groupBy.mockResolvedValue([]);
      prisma.$queryRaw.mockResolvedValue([]);
      const page = await service.listThreads('pat', '1', 'c0');
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).toBe('a1');
      expect(prisma.appointment.findMany.mock.calls[2][0]).toMatchObject({
        cursor: { id: 'c0' },
        skip: 1,
      });
    });

    it('marks cancelled, no-show and long-completed threads closed with a reason', async () => {
      const old = new Date(Date.now() - 40 * 86400000);
      prisma.appointment.findMany.mockResolvedValue([
        row('c', { status: 'CANCELLED' }),
        row('n', { status: 'NO_SHOW' }),
        row('o', { status: 'COMPLETED', date: old }),
        row('r', { status: 'COMPLETED' }),
      ]);
      prisma.chatMessage.groupBy.mockResolvedValue([]);
      prisma.$queryRaw.mockResolvedValue([]);
      const { items } = await service.listThreads('pat');
      expect(items.map((i) => i.closedReason)).toEqual([
        'CANCELLED',
        'NO_SHOW',
        'COMPLETED_OVER_30_DAYS',
        null,
      ]);
    });
  });
});
