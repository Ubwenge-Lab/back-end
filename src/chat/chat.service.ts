import {
  Injectable,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AppointmentStatus, Prisma } from '@prisma/client';

export const CHAT_MAX_LENGTH = 2000;
export const CHAT_THREADS_DEFAULT_LIMIT = 50;
export const CHAT_THREADS_MAX_LIMIT = 100;
export const CHAT_PREVIEW_MAX = 80;
export const CHAT_NOTIFY_WINDOW_MS = 5 * 60 * 1000;

const MESSAGE_SELECT = {
  id: true,
  appointmentId: true,
  content: true,
  senderId: true,
  receiverId: true,
  createdAt: true,
  isRead: true,
  readAt: true,
  clientMessageId: true,
} satisfies Prisma.ChatMessageSelect;

@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Validates if a user (Doctor or Patient) has access to this chat room.
   * Enforces the < 30 days rule for completed appointments.
   */
  async validateChatAccess(userId: string, appointmentId: string) {
    const appointment = await this.prisma.appointment.findUnique({
      where: { id: appointmentId },
      include: {
        patient: true,
        doctor: true,
      },
    });

    if (!appointment) {
      throw new NotFoundException('Appointment not found');
    }

    const isPatient = appointment.patient.userId === userId;
    const isDoctor = appointment.doctor.userId === userId;

    if (!isPatient && !isDoctor) {
      throw new ForbiddenException(
        'You are not authorized to access this chat room',
      );
    }

    // Enforce the 30-day chat boundary for completed appointments
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    if (appointment.status === AppointmentStatus.COMPLETED) {
      if (appointment.date < thirtyDaysAgo) {
        throw new ForbiddenException(
          'Chat is closed. This appointment was completed over 30 days ago.',
        );
      }
    } else if (
      appointment.status === AppointmentStatus.CANCELLED ||
      appointment.status === AppointmentStatus.NO_SHOW
    ) {
      throw new ForbiddenException(
        'Chat is not available for cancelled or no-show appointments.',
      );
    }

    // Determine the receiver's User ID so the gateway knows who to notify
    const receiverId = isPatient
      ? appointment.doctor.userId
      : appointment.patient.userId;

    return { appointment, receiverId };
  }

  /** Trim and bound the text; the code is stable for clients. */
  normalizeContent(content: unknown): string {
    if (typeof content !== 'string') {
      throw new BadRequestException({
        code: 'MESSAGE_INVALID',
        message: 'Message content must be text',
      });
    }
    const text = content.trim();
    if (!text) {
      throw new BadRequestException({
        code: 'MESSAGE_EMPTY',
        message: 'Message cannot be empty',
      });
    }
    if (text.length > CHAT_MAX_LENGTH) {
      throw new BadRequestException({
        code: 'MESSAGE_TOO_LONG',
        message: `Message is too long (max ${CHAT_MAX_LENGTH} characters)`,
      });
    }
    return text;
  }

  normalizeClientMessageId(id: unknown): string | null {
    if (id === undefined || id === null || id === '') return null;
    if (
      typeof id !== 'string' ||
      id.length > 100 ||
      !/^[A-Za-z0-9._:-]+$/.test(id)
    ) {
      throw new BadRequestException({
        code: 'CLIENT_MESSAGE_ID_INVALID',
        message:
          'clientMessageId must be 1-100 characters of A-Z a-z 0-9 . _ : -',
      });
    }
    return id;
  }

  static assertAppointmentId(appointmentId: unknown): string {
    if (
      typeof appointmentId !== 'string' ||
      !appointmentId ||
      appointmentId.length > 64
    ) {
      throw new BadRequestException({
        code: 'APPOINTMENT_ID_INVALID',
        message: 'appointmentId is required',
      });
    }
    return appointmentId;
  }

  /**
   * Authorises, validates and stores a message. The sender is always the
   * authenticated user. With a clientMessageId a retry returns the stored
   * message (`created: false`) instead of a duplicate.
   */
  async sendMessage(
    userId: string,
    appointmentId: string,
    rawContent: unknown,
    rawClientMessageId?: unknown,
  ) {
    ChatService.assertAppointmentId(appointmentId);
    const content = this.normalizeContent(rawContent);
    const clientMessageId = this.normalizeClientMessageId(rawClientMessageId);
    const { receiverId } = await this.validateChatAccess(userId, appointmentId);

    if (clientMessageId) {
      const existing = await this.findByClientId(
        userId,
        clientMessageId,
        appointmentId,
      );
      if (existing) return { message: existing, receiverId, created: false };
    }
    try {
      const message = await this.prisma.chatMessage.create({
        data: {
          appointmentId,
          senderId: userId,
          receiverId,
          content,
          clientMessageId,
        },
        select: MESSAGE_SELECT,
      });
      return { message, receiverId, created: true };
    } catch (e) {
      if (
        clientMessageId &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const existing = await this.findByClientId(
          userId,
          clientMessageId,
          appointmentId,
        );
        if (existing) return { message: existing, receiverId, created: false };
      }
      throw e;
    }
  }

  private async findByClientId(
    userId: string,
    clientMessageId: string,
    appointmentId: string,
  ) {
    const existing = await this.prisma.chatMessage.findUnique({
      where: {
        senderId_clientMessageId: { senderId: userId, clientMessageId },
      },
      select: MESSAGE_SELECT,
    });
    if (existing && existing.appointmentId !== appointmentId) {
      throw new ConflictException({
        code: 'CLIENT_MESSAGE_ID_REUSED',
        message:
          'This clientMessageId was already used for another conversation',
      });
    }
    return existing;
  }

  /**
   * True (and records it) when the receiver should get a push notification:
   * at most one per appointment per 5 minutes.
   */
  async claimNotificationSlot(
    messageId: string,
    appointmentId: string,
    receiverId: string,
  ) {
    const since = new Date(Date.now() - CHAT_NOTIFY_WINDOW_MS);
    const recent = await this.prisma.chatMessage.findFirst({
      where: { appointmentId, receiverId, notifiedAt: { gt: since } },
      select: { id: true },
    });
    if (recent) return false;
    await this.prisma.chatMessage.update({
      where: { id: messageId },
      data: { notifiedAt: new Date() },
    });
    return true;
  }

  /**
   * Retrieves the chat history and marks the other party's messages as read
   * (idempotent). `markedRead` is the number of messages flipped by this call.
   */
  async getChatHistory(userId: string, appointmentId: string) {
    const { messages } = await this.getChatHistoryWithReceipt(
      userId,
      appointmentId,
    );
    return messages;
  }

  async getChatHistoryWithReceipt(userId: string, appointmentId: string) {
    ChatService.assertAppointmentId(appointmentId);
    await this.validateChatAccess(userId, appointmentId);

    const readAt = new Date();
    const marked = await this.prisma.chatMessage.updateMany({
      where: { appointmentId, receiverId: userId, isRead: false },
      data: { isRead: true, readAt },
    });
    const messages = await this.prisma.chatMessage.findMany({
      where: { appointmentId },
      orderBy: { createdAt: 'asc' },
      select: MESSAGE_SELECT,
    });
    return { messages, markedRead: marked.count, readAt, readerId: userId };
  }

  /** Per-appointment unread counts for the signed-in user (open chats only). */
  async getUnreadCounts(userId: string) {
    const rows = await this.prisma.chatMessage.groupBy({
      by: ['appointmentId'],
      where: {
        receiverId: userId,
        isRead: false,
        appointment: {
          status: {
            notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW],
          },
        },
      },
      _count: { _all: true },
    });
    const items = rows.map((r) => ({
      appointmentId: r.appointmentId,
      unread: r._count._all,
    }));
    return { total: items.reduce((n, i) => n + i.unread, 0), items };
  }

  /**
   * Thread list for the signed-in user (own appointments only). Read-only:
   * never marks anything read. Three queries total regardless of page size:
   * appointments page, unread groupBy, last message per appointment.
   */
  async listThreads(userId: string, rawLimit?: unknown, cursor?: unknown) {
    let take = CHAT_THREADS_DEFAULT_LIMIT;
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1) {
        throw new BadRequestException('limit must be a positive integer');
      }
      take = Math.min(n, CHAT_THREADS_MAX_LIMIT);
    }
    if (cursor !== undefined && cursor !== null && cursor !== '') {
      if (typeof cursor !== 'string' || cursor.length > 64) {
        throw new BadRequestException('Invalid cursor');
      }
    }
    const cursorId = typeof cursor === 'string' && cursor ? cursor : undefined;

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const rows = await this.prisma.appointment.findMany({
      where: {
        AND: [
          { OR: [{ patient: { userId } }, { doctor: { userId } }] },
          {
            OR: [
              {
                status: {
                  notIn: [
                    AppointmentStatus.CANCELLED,
                    AppointmentStatus.NO_SHOW,
                    AppointmentStatus.COMPLETED,
                  ],
                },
              },
              {
                status: AppointmentStatus.COMPLETED,
                date: { gte: thirtyDaysAgo },
              },
              // closed chats stay listed (read-only marker) once they have history
              { chatMessages: { some: {} } },
            ],
          },
        ],
      },
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      select: {
        id: true,
        status: true,
        date: true,
        patient: { select: { userId: true, firstName: true, lastName: true } },
        doctor: { select: { userId: true, firstName: true, lastName: true } },
      },
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const ids = page.map((r) => r.id);

    const [unreadRows, lastRows] = ids.length
      ? await Promise.all([
          this.prisma.chatMessage.groupBy({
            by: ['appointmentId'],
            where: {
              appointmentId: { in: ids },
              receiverId: userId,
              isRead: false,
            },
            _count: { _all: true },
          }),
          this.prisma.$queryRaw<
            {
              appointmentId: string;
              senderId: string;
              createdAt: Date;
              preview: string;
            }[]
          >(Prisma.sql`
            SELECT DISTINCT ON ("appointmentId")
              "appointmentId", "senderId", "createdAt",
              LEFT(content, ${CHAT_PREVIEW_MAX}::int) AS preview
            FROM chat_messages
            WHERE "appointmentId" IN (${Prisma.join(ids)})
            ORDER BY "appointmentId", "createdAt" DESC, id DESC`),
        ])
      : [[], []];
    const unread = new Map(
      unreadRows.map((r) => [r.appointmentId, r._count._all]),
    );
    const last = new Map(lastRows.map((r) => [r.appointmentId, r]));

    const items = page.map((a) => {
      const iAmPatient = a.patient.userId === userId;
      const other = iAmPatient ? a.doctor : a.patient;
      const name =
        [other.firstName, other.lastName].filter(Boolean).join(' ').trim() ||
        (iAmPatient ? 'Doctor' : 'Patient');
      const l = last.get(a.id);
      const closedReason = ChatService.closedReason(
        a.status,
        a.date,
        thirtyDaysAgo,
      );
      return {
        appointmentId: a.id,
        otherPartyName: name,
        lastMessage: l
          ? {
              preview: l.preview,
              createdAt: l.createdAt,
              mine: l.senderId === userId,
            }
          : null,
        unreadCount: unread.get(a.id) ?? 0,
        closed: closedReason !== null,
        closedReason,
      };
    });
    return {
      items,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  static closedReason(
    status: AppointmentStatus,
    date: Date,
    thirtyDaysAgo: Date,
  ): 'CANCELLED' | 'NO_SHOW' | 'COMPLETED_OVER_30_DAYS' | null {
    if (status === AppointmentStatus.CANCELLED) return 'CANCELLED';
    if (status === AppointmentStatus.NO_SHOW) return 'NO_SHOW';
    if (status === AppointmentStatus.COMPLETED && date < thirtyDaysAgo)
      return 'COMPLETED_OVER_30_DAYS';
    return null;
  }
}
