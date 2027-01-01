import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import {
  ChatMessageType,
  ChatRoomStatus,
  ChatSenderRole,
  JobWorkStatus,
  JobStatus,
  NotificationType,
  Prisma,
  UserRole,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService } from '../audit/audit.service';
import { PermissionsService } from '../staff/permissions.service';
import { isStaffRole } from '../staff/staff-roles';
import { PrismaService } from '../database/prisma.service';
import { JobsService } from '../jobs/jobs.service';
import { JobWorkStatusDto } from '../jobs/dto/job-action.dto';
import { PushService } from '../notifications/push.service';
import { StorageService } from '../storage/storage.service';
import { ChatRealtimeService } from './chat-realtime.service';
import { ChatMediaConverter } from './chat-media-converter.service';
import {
  CHAT_EDIT_WINDOW_MS,
  CHAT_MEDIA_DOWNLOAD_TTL_SECONDS,
} from './chat.constants';
import {
  PostChatContactDto,
  PostChatLocationDto,
} from './dto/chat-message-extras.dto';
import { chatPushBody } from './chat-push.util';
import {
  ChatUpload,
  safeChatFileName,
  validateChatUpload,
} from './chat-media.util';

const CHAT_ROOM_INCLUDE = {
  job: {
    select: {
      id: true,
      customerId: true,
      technicianId: true,
      status: true,
      cooperationStatus: true,
      customerConfirmedAt: true,
      technicianConfirmedAt: true,
      workStatus: true,
      workStatusReason: true,
      completionConfirmationDueAt: true,
      description: true,
      serviceCategory: { select: { name: true } },
      otherServiceName: true,
      customer: { select: { id: true, fullName: true } },
    },
  },
  assignmentHistory: {
    select: {
      id: true,
      technicianId: true,
      endedAt: true,
      technician: {
        select: {
          userId: true,
          user: { select: { id: true, fullName: true } },
        },
      },
    },
  },
  members: {
    select: {
      id: true,
      userId: true,
      role: true,
      blockedAt: true,
      blockReason: true,
      archivedAt: true,
    },
  },
} satisfies Prisma.ChatRoomInclude;

type ChatRoomDetails = Prisma.ChatRoomGetPayload<{
  include: typeof CHAT_ROOM_INCLUDE;
}>;

const CHAT_MESSAGE_INCLUDE = {
  reads: { select: { userId: true, readAt: true } },
  reactions: {
    select: { userId: true, emoji: true },
    orderBy: { createdAt: 'asc' as const },
  },
  replyTo: {
    select: {
      id: true,
      senderId: true,
      senderRole: true,
      type: true,
      text: true,
      originalFileName: true,
      isTombstone: true,
      blockedAt: true,
    },
  },
} satisfies Prisma.ChatMessageInclude;

type ChatMessageDetails = Prisma.ChatMessageGetPayload<{
  include: typeof CHAT_MESSAGE_INCLUDE;
}>;

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly realtime: ChatRealtimeService,
    private readonly permissions: PermissionsService,
    private readonly converter: ChatMediaConverter,
    private readonly push: PushService,
  ) {}

  async listForMember(userId: string) {
    const memberships = await this.prisma.chatRoomMember.findMany({
      where: { userId, archivedAt: null, blockedAt: null },
      include: { room: { include: CHAT_ROOM_INCLUDE } },
      orderBy: [{ room: { updatedAt: 'desc' } }, { roomId: 'asc' }],
    });
    if (!memberships.length) return [];
    const unreadSummaries = await this.prisma.$queryRaw<
      {
        roomId: string;
        unreadCount: number;
        firstUnreadMessageId: string | null;
      }[]
    >`
      SELECT room_member."roomId",
        COUNT(chat_message."id")::int AS "unreadCount",
        (
          ARRAY_AGG(
            chat_message."id"
            ORDER BY chat_message."createdAt", chat_message."id"
          ) FILTER (WHERE chat_message."id" IS NOT NULL)
        )[1] AS "firstUnreadMessageId"
      FROM "chat_room_members" AS room_member
      LEFT JOIN "chat_messages" AS chat_message
        ON chat_message."roomId" = room_member."roomId"
        AND chat_message."senderId" IS DISTINCT FROM ${userId}
        AND chat_message."isTombstone" = false
        AND chat_message."blockedAt" IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "chat_message_reads" AS receipt
          WHERE receipt."messageId" = chat_message."id"
            AND receipt."userId" = ${userId}
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "chat_message_hidden" AS hidden
          WHERE hidden."messageId" = chat_message."id"
            AND hidden."userId" = ${userId}
        )
      WHERE room_member."userId" = ${userId}
        AND room_member."archivedAt" IS NULL
        AND room_member."blockedAt" IS NULL
      GROUP BY room_member."roomId"`;
    const unreadByRoom = new Map<string, (typeof unreadSummaries)[number]>(
      unreadSummaries.map(
        (summary): [string, (typeof unreadSummaries)[number]] => [
          summary.roomId,
          summary,
        ],
      ),
    );
    return memberships.map(({ room, ...membership }) => ({
      ...this.roomResponse(room, membership),
      unreadCount: unreadByRoom.get(room.id)?.unreadCount ?? 0,
      firstUnreadMessageId:
        unreadByRoom.get(room.id)?.firstUnreadMessageId ?? null,
    }));
  }

  async getForMember(userId: string, role: UserRole, roomId: string) {
    const room = await this.findRoom(roomId);
    const member = await this.assertCanRead(room, userId, role);
    return this.roomResponse(room, member ?? undefined);
  }

  async listForAdmin() {
    const rooms = await this.prisma.chatRoom.findMany({
      include: CHAT_ROOM_INCLUDE,
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    return rooms.map((room) => this.roomResponse(room, undefined, true));
  }

  async getForAdmin(roomId: string) {
    return this.roomResponse(await this.findRoom(roomId), undefined, true);
  }

  async listMessages(
    userId: string,
    role: UserRole,
    roomId: string,
    limit: number,
    beforeMessageId?: string,
    afterMessageId?: string,
  ) {
    if (beforeMessageId && afterMessageId) {
      throw new BadRequestException(
        'Use either beforeMessageId or afterMessageId, not both.',
      );
    }
    const room = await this.findRoom(roomId);
    const member = await this.assertCanRead(room, userId, role);
    if (member?.archivedAt) throw new NotFoundException('Chat room not found.');

    let cursor: { id: string } | undefined;
    const isAfterCursor = Boolean(afterMessageId);
    const cursorMessageId = beforeMessageId ?? afterMessageId;
    if (cursorMessageId) {
      const target = await this.prisma.chatMessage.findFirst({
        where: { id: cursorMessageId, roomId },
        select: { id: true },
      });
      if (!target) throw new NotFoundException('Chat message not found.');
      cursor = target;
    }
    const messages = await this.prisma.chatMessage.findMany({
      where: {
        roomId,
        // Administrators see messages a member removed from their own view.
        ...(isStaffRole(role) ? {} : { hiddenFor: { none: { userId } } }),
      },
      include: CHAT_MESSAGE_INCLUDE,
      orderBy: isAfterCursor
        ? [{ createdAt: 'asc' }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      ...(cursor ? { cursor, skip: isAfterCursor ? 0 : 1 } : {}),
    });
    return {
      items: await Promise.all(
        messages.map((message) =>
          this.messageResponse(message, userId, isStaffRole(role)),
        ),
      ),
      nextCursor:
        messages.length === limit ? messages[messages.length - 1].id : null,
    };
  }

  async postText(
    userId: string,
    role: UserRole,
    roomId: string,
    text: string,
    replyToMessageId?: string,
  ) {
    const body = text.trim();
    if (!body || body.length > 4_000) {
      throw new BadRequestException(
        'Text messages must contain 1 to 4000 characters.',
      );
    }
    return this.postContent(
      userId,
      role,
      roomId,
      {
        type: isStaffRole(role) ? ChatMessageType.SYSTEM : ChatMessageType.TEXT,
        text: body,
      },
      replyToMessageId,
    );
  }

  /** Shares a place. `text` keeps it readable where the type is unknown. */
  async postLocation(
    userId: string,
    role: UserRole,
    roomId: string,
    dto: PostChatLocationDto,
  ) {
    const { latitude, longitude } = dto;
    const name = dto.name || null;
    const address = dto.address || null;
    const link = `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;
    return this.postContent(
      userId,
      role,
      roomId,
      {
        type: ChatMessageType.LOCATION,
        text: [name, address, link].filter(Boolean).join('\n'),
        payload: { latitude, longitude, name, address },
      },
      dto.replyToMessageId,
    );
  }

  /** Shares a person from the sender's address book. */
  async postContact(
    userId: string,
    role: UserRole,
    roomId: string,
    dto: PostChatContactDto,
  ) {
    const phoneNumbers = dto.phoneNumbers.map((number) => number.trim());
    return this.postContent(
      userId,
      role,
      roomId,
      {
        type: ChatMessageType.CONTACT,
        text: [dto.name, ...phoneNumbers].join('\n'),
        payload: { name: dto.name, phoneNumbers },
      },
      dto.replyToMessageId,
    );
  }

  private async postContent(
    userId: string,
    role: UserRole,
    roomId: string,
    content: Pick<
      Prisma.ChatMessageUncheckedCreateInput,
      'type' | 'text' | 'payload'
    >,
    replyToMessageId?: string,
  ) {
    const { message, room } = await this.prisma.$transaction(async (tx) => {
      await this.lockRoomJob(tx, roomId);
      const room = await this.findRoomWith(tx, roomId);
      await this.assertCanWrite(room, userId, role);
      const created = await tx.chatMessage.create({
        data: {
          roomId,
          senderId: userId,
          senderRole: this.senderRole(role),
          ...content,
          ...(await this.replyTarget(tx, roomId, userId, replyToMessageId)),
        },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await tx.chatRoom.update({
        where: { id: roomId },
        data: { updatedAt: new Date() },
      });
      await this.audit.log(
        {
          entityType: 'ChatMessage',
          entityId: created.id,
          action: isStaffRole(role)
            ? 'ADMIN_CHAT_MESSAGE_SENT'
            : 'CHAT_MESSAGE_SENT',
          actorId: userId,
          metadata: { roomId, messageType: created.type },
        },
        tx,
      );
      return { message: created, room };
    });
    const response = await this.messageResponse(
      message,
      userId,
      isStaffRole(role),
    );
    this.realtime.publish(roomId, 'chat:message:new', response);
    this.pushNewMessage(room, message);
    return response;
  }

  /**
   * Alerts the phones of everyone else in the room. Only a push: chats keep
   * their own unread counts, so nothing is added to the notification list.
   * Delivery is best effort and never holds up the sender.
   */
  private pushNewMessage(room: ChatRoomDetails, message: ChatMessageDetails) {
    const title =
      message.senderRole === ChatSenderRole.ADMIN
        ? 'TapFundi support'
        : ((message.senderRole === ChatSenderRole.TECHNICIAN
            ? room.assignmentHistory.technician?.user.fullName
            : room.job.customer?.fullName
          )?.trim() ??
            '') ||
          'New message';
    for (const member of room.members) {
      if (
        member.userId === message.senderId ||
        member.blockedAt ||
        member.archivedAt
      ) {
        continue;
      }
      void this.push.sendToUser(member.userId, {
        title,
        body: chatPushBody(message),
        data: {
          type: NotificationType.CONVERSATION_MESSAGE,
          jobId: room.jobId,
          roomId: room.id,
          messageId: message.id,
        },
      });
    }
  }

  /** The answered message must be in the same room and still visible. */
  private async replyTarget(
    tx: Prisma.TransactionClient,
    roomId: string,
    userId: string,
    messageId?: string,
  ): Promise<{ replyToId?: string }> {
    if (!messageId) return {};
    const target = await tx.chatMessage.findFirst({
      where: {
        id: messageId,
        roomId,
        isTombstone: false,
        blockedAt: null,
        hiddenFor: { none: { userId } },
      },
      select: { id: true },
    });
    if (!target) {
      throw new NotFoundException('The message you are answering is gone.');
    }
    return { replyToId: target.id };
  }

  async postMedia(
    userId: string,
    role: UserRole,
    roomId: string,
    type: ChatMessageType,
    upload: ChatUpload,
    durationSeconds?: number,
    replyToMessageId?: string,
  ) {
    const room = await this.findRoom(roomId);
    await this.assertCanWrite(room, userId, role);
    const validated = await this.converter.prepare(
      upload,
      validateChatUpload(upload, type, durationSeconds),
      type,
    );
    const objectKey = `chat/${roomId}/${randomUUID()}.${validated.extension}`;
    await this.storage.put(objectKey, validated.buffer, validated.mimeType);
    let message: ChatMessageDetails;
    try {
      message = await this.prisma.$transaction(async (tx) => {
        await this.lockRoomJob(tx, roomId);
        const current = await this.findRoomWith(tx, roomId);
        await this.assertCanWrite(current, userId, role);
        const created = await tx.chatMessage.create({
          data: {
            roomId,
            senderId: userId,
            senderRole: this.senderRole(role),
            type,
            objectKey,
            mimeType: validated.mimeType,
            originalFileName: safeChatFileName(validated.fileName),
            sizeBytes: validated.sizeBytes,
            durationSeconds: validated.durationSeconds,
            waveform: validated.waveform,
            ...(await this.replyTarget(tx, roomId, userId, replyToMessageId)),
          },
          include: CHAT_MESSAGE_INCLUDE,
        });
        await tx.chatRoom.update({
          where: { id: roomId },
          data: { updatedAt: new Date() },
        });
        await this.audit.log(
          {
            entityType: 'ChatMessage',
            entityId: created.id,
            action: 'CHAT_MEDIA_SENT',
            actorId: userId,
            metadata: {
              roomId,
              messageType: type,
              mimeType: validated.mimeType,
              sizeBytes: validated.sizeBytes,
            },
          },
          tx,
        );
        return created;
      });
    } catch (error) {
      try {
        await this.storage.delete(objectKey);
      } catch (cleanupError) {
        this.logger.error(
          `Could not remove chat upload ${objectKey}: ${this.errorMessage(cleanupError)}`,
        );
      }
      throw error;
    }
    const response = await this.messageResponse(
      message,
      userId,
      isStaffRole(role),
    );
    this.realtime.publish(roomId, 'chat:message:new', response);
    this.pushNewMessage(room, message);
    return response;
  }

  async downloadMedia(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
  ) {
    const room = await this.findRoom(roomId);
    const member = await this.assertCanRead(room, userId, role);
    if (member?.archivedAt)
      throw new NotFoundException('Chat message not found.');
    const message = await this.prisma.chatMessage.findFirst({
      where: { id: messageId, roomId },
    });
    if (
      !message?.objectKey ||
      message.isTombstone ||
      (message.blockedAt && !isStaffRole(role))
    ) {
      throw new NotFoundException('Chat attachment not found.');
    }
    const file = await this.storage.get(message.objectKey);
    const name = safeChatFileName(message.originalFileName ?? 'attachment');
    return new StreamableFile(file, {
      type: message.mimeType ?? 'application/octet-stream',
      length: file.length,
      disposition: `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  }

  async markRead(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
  ) {
    if (isStaffRole(role)) {
      throw new ForbiddenException(
        'Administrators cannot create member read receipts.',
      );
    }
    const marked = await this.prisma.$transaction(async (tx) => {
      const room = await this.findRoomWith(tx, roomId);
      await this.assertCanRead(room, userId, role);
      const target = await tx.chatMessage.findFirst({
        where: { id: messageId, roomId },
        select: { id: true, createdAt: true },
      });
      if (!target) throw new NotFoundException('Chat message not found.');
      await tx.$queryRaw`
        SELECT "id" FROM "chat_messages"
        WHERE "roomId" = ${roomId}
          AND "senderId" <> ${userId}
          AND "createdAt" <= ${target.createdAt}
          AND "isTombstone" = false
          AND "blockedAt" IS NULL
        ORDER BY "id"
        FOR UPDATE`;
      const incoming = await tx.chatMessage.findMany({
        where: {
          roomId,
          senderId: { not: userId },
          createdAt: { lte: target.createdAt },
          isTombstone: false,
          blockedAt: null,
          reads: { none: { userId } },
        },
        select: { id: true },
      });
      const readAt = new Date();
      if (incoming.length) {
        await tx.chatMessageRead.createMany({
          data: incoming.map(({ id }) => ({ messageId: id, userId, readAt })),
          skipDuplicates: true,
        });
        // Older apps do not report delivery, but a seen message has arrived.
        await tx.chatMessage.updateMany({
          where: {
            id: { in: incoming.map(({ id }) => id) },
            deliveredAt: null,
          },
          data: { deliveredAt: readAt },
        });
      }
      return { userId, messageId, readAt, count: incoming.length };
    });
    this.realtime.publish(roomId, 'chat:message:read', marked);
    return marked;
  }

  /** The member's device received every message up to this one. */
  async markDelivered(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
  ) {
    if (isStaffRole(role)) {
      throw new ForbiddenException(
        'Administrators cannot create member delivery receipts.',
      );
    }
    const room = await this.findRoom(roomId);
    await this.assertCanRead(room, userId, role);
    const target = await this.prisma.chatMessage.findFirst({
      where: { id: messageId, roomId },
      select: { createdAt: true },
    });
    if (!target) throw new NotFoundException('Chat message not found.');
    const deliveredAt = new Date();
    const { count } = await this.prisma.chatMessage.updateMany({
      where: {
        roomId,
        senderId: { not: userId },
        createdAt: { lte: target.createdAt },
        deliveredAt: null,
      },
      data: { deliveredAt },
    });
    const receipt = { roomId, userId, messageId, deliveredAt, count };
    if (count) this.realtime.publish(roomId, 'chat:message:delivered', receipt);
    return receipt;
  }

  /** Sets the member's reaction to a message, or removes it with `null`. */
  async react(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
    emoji: string | null,
  ) {
    const room = await this.findRoom(roomId);
    await this.assertCanWrite(room, userId, role);
    const current = await this.prisma.chatMessage.findFirst({
      where: {
        id: messageId,
        roomId,
        isTombstone: false,
        blockedAt: null,
        type: { not: ChatMessageType.SYSTEM },
      },
      select: { id: true },
    });
    if (!current) throw new NotFoundException('Chat message not found.');
    if (emoji) {
      await this.prisma.chatMessageReaction.upsert({
        where: { messageId_userId: { messageId, userId } },
        create: { messageId, userId, emoji },
        update: { emoji },
      });
    } else {
      await this.prisma.chatMessageReaction.deleteMany({
        where: { messageId, userId },
      });
    }
    const message = await this.prisma.chatMessage.findUniqueOrThrow({
      where: { id: messageId },
      include: CHAT_MESSAGE_INCLUDE,
    });
    const response = await this.messageResponse(message, userId);
    this.realtime.publish(roomId, 'chat:message:updated', response);
    return response;
  }

  /** Removes a message from this member's view only. */
  async hideMessage(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
  ) {
    const room = await this.findRoom(roomId);
    await this.assertCanRead(room, userId, role);
    const message = await this.prisma.chatMessage.findFirst({
      where: { id: messageId, roomId },
      select: { id: true },
    });
    if (!message) throw new NotFoundException('Chat message not found.');
    await this.prisma.chatMessageHidden.upsert({
      where: { messageId_userId: { messageId, userId } },
      create: { messageId, userId },
      update: {},
    });
    return { roomId, messageId, hidden: true };
  }

  async editText(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
    text: string,
  ) {
    const message = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "chat_messages" WHERE "id" = ${messageId} FOR UPDATE`;
      const current = await tx.chatMessage.findFirst({
        where: { id: messageId, roomId },
        include: CHAT_MESSAGE_INCLUDE,
      });
      if (!current) throw new NotFoundException('Chat message not found.');
      await this.lockRoomJob(tx, roomId);
      const room = await this.findRoomWith(tx, roomId);
      await this.assertCanWrite(room, userId, role);
      if (
        current.senderId !== userId ||
        current.type !== ChatMessageType.TEXT ||
        current.isTombstone ||
        current.blockedAt
      ) {
        throw new ConflictException(
          'Only your visible text messages can be edited.',
        );
      }
      if (Date.now() - current.createdAt.getTime() > CHAT_EDIT_WINDOW_MS) {
        throw new ConflictException(
          'A message can be edited for 15 minutes after it is sent.',
        );
      }
      const updated = await tx.chatMessage.update({
        where: { id: messageId },
        data: { text: text.trim(), editedAt: new Date() },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'ChatMessage',
          entityId: messageId,
          action: 'CHAT_MESSAGE_EDITED',
          actorId: userId,
          metadata: { roomId },
        },
        tx,
      );
      return updated;
    });
    const response = await this.messageResponse(message, userId);
    this.realtime.publish(roomId, 'chat:message:updated', response);
    return response;
  }

  async deleteUnreadMessage(
    userId: string,
    role: UserRole,
    roomId: string,
    messageId: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "chat_messages" WHERE "id" = ${messageId} FOR UPDATE`;
      const current = await tx.chatMessage.findFirst({
        where: { id: messageId, roomId },
        include: CHAT_MESSAGE_INCLUDE,
      });
      if (!current) throw new NotFoundException('Chat message not found.');
      await this.lockRoomJob(tx, roomId);
      const room = await this.findRoomWith(tx, roomId);
      await this.assertCanWrite(room, userId, role);
      if (current.senderId !== userId || current.isTombstone) {
        throw new ConflictException(
          'Only your visible messages can be deleted.',
        );
      }
      if (current.reads.some((receipt) => receipt.userId !== userId)) {
        throw new ConflictException(
          'A message cannot be deleted after it is seen.',
        );
      }
      const objectKey = current.objectKey;
      const updated = await tx.chatMessage.update({
        where: { id: messageId },
        data: {
          text: null,
          objectKey: null,
          mimeType: null,
          originalFileName: null,
          sizeBytes: null,
          durationSeconds: null,
          waveform: [],
          payload: Prisma.DbNull,
          deletedAt: new Date(),
          deletedById: userId,
          isTombstone: true,
        },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'ChatMessage',
          entityId: messageId,
          action: 'CHAT_MESSAGE_TOMBSTONED',
          actorId: userId,
          metadata: { roomId, hadAttachment: Boolean(objectKey) },
        },
        tx,
      );
      return { message: updated, objectKey };
    });
    if (result.objectKey) await this.removeStoredObject(result.objectKey);
    const response = await this.messageResponse(result.message, userId);
    this.realtime.publish(roomId, 'chat:message:deleted', response);
    return response;
  }

  async setMessageBlocked(
    adminId: string,
    roomId: string,
    messageId: string,
    blocked: boolean,
    reason?: string,
  ) {
    const message = await this.prisma.$transaction(async (tx) => {
      const current = await tx.chatMessage.findFirst({
        where: { id: messageId, roomId },
      });
      if (!current) throw new NotFoundException('Chat message not found.');
      const updated = await tx.chatMessage.update({
        where: { id: messageId },
        data: {
          blockedAt: blocked ? new Date() : null,
          blockedById: blocked ? adminId : null,
          blockReason: blocked
            ? reason?.trim() || 'Blocked by administrator.'
            : null,
        },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'ChatMessage',
          entityId: messageId,
          action: blocked ? 'CHAT_MESSAGE_BLOCKED' : 'CHAT_MESSAGE_UNBLOCKED',
          actorId: adminId,
          metadata: { roomId, reason: reason ?? null },
        },
        tx,
      );
      return updated;
    });
    const response = await this.messageResponse(message, adminId, true);
    this.realtime.publish(roomId, 'chat:message:moderated', response);
    return response;
  }

  async permanentlyDeleteMessage(
    adminId: string,
    roomId: string,
    messageId: string,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const current = await tx.chatMessage.findFirst({
        where: { id: messageId, roomId },
      });
      if (!current) throw new NotFoundException('Chat message not found.');
      const objectKey = current.objectKey;
      const message = await tx.chatMessage.update({
        where: { id: messageId },
        data: {
          text: null,
          objectKey: null,
          mimeType: null,
          originalFileName: null,
          sizeBytes: null,
          durationSeconds: null,
          waveform: [],
          payload: Prisma.DbNull,
          deletedAt: new Date(),
          deletedById: adminId,
          isTombstone: true,
        },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'ChatMessage',
          entityId: messageId,
          action: 'ADMIN_CHAT_MESSAGE_DELETED',
          actorId: adminId,
          metadata: { roomId, hadAttachment: Boolean(objectKey) },
        },
        tx,
      );
      return { message, objectKey };
    });
    if (result.objectKey) await this.removeStoredObject(result.objectKey);
    const response = await this.messageResponse(result.message, adminId, true);
    this.realtime.publish(roomId, 'chat:message:deleted', response);
    return response;
  }

  async setMemberBlocked(
    adminId: string,
    roomId: string,
    memberUserId: string,
    blocked: boolean,
    reason?: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockRoomJob(tx, roomId);
      const member = await tx.chatRoomMember.findUnique({
        where: { roomId_userId: { roomId, userId: memberUserId } },
        select: { id: true, role: true },
      });
      if (!member) throw new NotFoundException('Chat room member not found.');
      const saved = await tx.chatRoomMember.update({
        where: { id: member.id },
        data: {
          blockedAt: blocked ? new Date() : null,
          blockReason: blocked
            ? reason?.trim() || 'Blocked by administrator.'
            : null,
        },
        select: {
          roomId: true,
          userId: true,
          role: true,
          blockedAt: true,
          blockReason: true,
        },
      });
      await this.audit.log(
        {
          entityType: 'ChatRoom',
          entityId: roomId,
          action: blocked ? 'CHAT_MEMBER_BLOCKED' : 'CHAT_MEMBER_UNBLOCKED',
          actorId: adminId,
          metadata: { memberUserId, role: member.role, reason: reason ?? null },
        },
        tx,
      );
      return saved;
    });
    if (blocked) {
      await this.realtime.removeUserFromRoom(memberUserId, roomId);
    }
    this.realtime.publish(roomId, 'chat:member:moderated', updated);
    return updated;
  }

  async setRoomDisabled(
    adminId: string,
    roomId: string,
    disabled: boolean,
    reason?: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockRoomJob(tx, roomId);
      const room = await this.findRoomWith(tx, roomId);
      if (room.status === ChatRoomStatus.COMPLETED) {
        throw new ConflictException(
          'A completed job chat cannot be re-enabled.',
        );
      }
      if (
        !disabled &&
        room.job.status !== JobStatus.ASSIGNED &&
        room.job.status !== JobStatus.PAUSED
      ) {
        throw new ConflictException(
          'Only an active assignment chat can be re-enabled.',
        );
      }
      const saved = await tx.chatRoom.update({
        where: { id: roomId },
        data: {
          status: disabled ? ChatRoomStatus.DISABLED : ChatRoomStatus.ACTIVE,
          disabledAt: disabled ? new Date() : null,
          disabledById: disabled ? adminId : null,
          disabledReason: disabled
            ? reason?.trim() || 'Disabled by administrator.'
            : null,
        },
        include: CHAT_ROOM_INCLUDE,
      });
      await this.audit.log(
        {
          entityType: 'ChatRoom',
          entityId: roomId,
          action: disabled ? 'CHAT_ROOM_DISABLED' : 'CHAT_ROOM_ENABLED',
          actorId: adminId,
          metadata: { reason: reason ?? null },
        },
        tx,
      );
      return saved;
    });
    const response = this.roomResponse(updated, undefined, true);
    this.realtime.publish(roomId, 'chat:room:updated', response);
    return response;
  }

  async archiveRoom(userId: string, roomId: string) {
    const room = await this.findRoom(roomId);
    const member = this.assertMember(room, userId);
    const terminalStatuses: JobStatus[] = [
      JobStatus.COMPLETED,
      JobStatus.CANCELLED,
      JobStatus.FAILED,
    ];
    if (
      !room.assignmentHistory.endedAt &&
      !terminalStatuses.includes(room.job.status)
    ) {
      throw new ConflictException('An active job chat cannot be archived.');
    }
    const archivedAt = new Date();
    await this.prisma.chatRoomMember.update({
      where: { id: member.id },
      data: { archivedAt },
    });
    await this.audit.log({
      entityType: 'ChatRoom',
      entityId: roomId,
      action: 'CHAT_ROOM_ARCHIVED',
      actorId: userId,
    });
    await this.realtime.removeUserFromRoom(userId, roomId);
    return { roomId, archivedAt };
  }

  async confirmCooperation(userId: string, roomId: string) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const result = await this.jobs.confirmCooperation(
      userId,
      room.jobId,
      this.side(member.role),
    );
    this.publishJobUpdated(roomId, room.jobId);
    return result;
  }

  async denyPartnership(userId: string, roomId: string, reason: string) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const result = await this.jobs.denyPartnership(
      userId,
      room.jobId,
      this.side(member.role),
      { reason },
    );
    this.publishJobUpdated(roomId, room.jobId);
    return result;
  }

  async cancelJob(userId: string, roomId: string, reason: string) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const result =
      member.role === UserRole.CUSTOMER
        ? await this.jobs.cancelJob(userId, room.jobId, 'customer', { reason })
        : await this.jobs.dropJob(userId, room.jobId, { reason });
    this.publishJobUpdated(roomId, room.jobId);
    return result;
  }

  async updateWorkStatus(
    userId: string,
    roomId: string,
    dto: JobWorkStatusDto,
  ) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const side = this.side(member.role);
    const before = await this.prisma.job.findUnique({
      where: { id: room.jobId },
      select: { workStatus: true },
    });
    const result = await this.jobs.updateWorkStatus(
      userId,
      room.jobId,
      side,
      dto,
    );
    this.publishJobUpdated(roomId, room.jobId);
    await this.postWorkStatusNote(
      roomId,
      userId,
      side,
      before?.workStatus ?? null,
      dto,
    );
    return result;
  }

  /**
   * Records the work step in the chat itself ("The technician is on the way."),
   * so both sides see when each step happened. The status change has already
   * been saved, so a failure here is logged and never fails the request.
   */
  private async postWorkStatusNote(
    roomId: string,
    viewerId: string,
    side: 'customer' | 'technician',
    previous: JobWorkStatus | null,
    dto: JobWorkStatusDto,
  ) {
    const reason = dto.reason?.trim();
    const text =
      side === 'customer'
        ? 'The client confirmed the job is done.'
        : dto.status === JobWorkStatus.HEADING_TO_LOCATION
          ? 'The technician is on the way.'
          : dto.status === JobWorkStatus.ARRIVED
            ? 'The technician has arrived.'
            : dto.status === JobWorkStatus.IN_PROGRESS
              ? previous === JobWorkStatus.ON_HOLD
                ? 'The technician resumed the work.'
                : 'The technician started working.'
              : dto.status === JobWorkStatus.ON_HOLD
                ? `The technician put the work on hold${reason ? `: ${reason}` : '.'}`
                : dto.status === JobWorkStatus.COMPLETED
                  ? 'The technician marked the job as finished.'
                  : null;
    if (!text) return;
    try {
      const message = await this.prisma.chatMessage.create({
        data: {
          roomId,
          senderRole: ChatSenderRole.SYSTEM,
          type: ChatMessageType.SYSTEM,
          text,
        },
        include: CHAT_MESSAGE_INCLUDE,
      });
      await this.prisma.chatRoom.update({
        where: { id: roomId },
        data: { updatedAt: new Date() },
      });
      this.realtime.publish(
        roomId,
        'chat:message:new',
        await this.messageResponse(message, viewerId),
      );
    } catch (error) {
      this.logger.warn(
        `Could not post the work status note for room ${roomId}: ${String(error)}`,
      );
    }
  }

  async requestPause(userId: string, roomId: string) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const result = await this.jobs.requestPause(
      userId,
      room.jobId,
      this.side(member.role),
    );
    this.publishJobUpdated(roomId, room.jobId);
    return result;
  }

  async requestResume(userId: string, roomId: string) {
    const { room, member } = await this.getCurrentMember(userId, roomId);
    const result = await this.jobs.requestResume(
      userId,
      room.jobId,
      this.side(member.role),
    );
    this.publishJobUpdated(roomId, room.jobId);
    return result;
  }

  async authorizeSocketRoom(
    userId: string,
    role: UserRole,
    roomId: string,
    write = false,
  ) {
    const room = await this.findRoom(roomId);
    return write
      ? this.assertCanWrite(room, userId, role)
      : this.assertCanRead(room, userId, role);
  }

  private publishJobUpdated(roomId: string, jobId: string) {
    this.realtime.publish(roomId, 'chat:job:updated', { id: jobId });
  }

  private async getCurrentMember(userId: string, roomId: string) {
    const room = await this.findRoom(roomId);
    const member = this.assertMember(room, userId);
    if (
      room.assignmentHistory.endedAt ||
      room.job.technicianId !== room.assignmentHistory.technicianId
    ) {
      throw new ConflictException(
        'This chat is not for the current job assignment.',
      );
    }
    return { room, member };
  }

  private async findRoom(roomId: string): Promise<ChatRoomDetails> {
    const room = await this.prisma.chatRoom.findUnique({
      where: { id: roomId },
      include: CHAT_ROOM_INCLUDE,
    });
    if (!room) throw new NotFoundException('Chat room not found.');
    return room;
  }

  private async findRoomWith(
    tx: Prisma.TransactionClient,
    roomId: string,
  ): Promise<ChatRoomDetails> {
    const room = await tx.chatRoom.findUnique({
      where: { id: roomId },
      include: CHAT_ROOM_INCLUDE,
    });
    if (!room) throw new NotFoundException('Chat room not found.');
    return room;
  }

  private async lockRoomJob(tx: Prisma.TransactionClient, roomId: string) {
    await tx.$queryRaw`
      SELECT job."id"
      FROM "jobs" job
      JOIN "chat_rooms" room ON room."jobId" = job."id"
      WHERE room."id" = ${roomId}
      FOR UPDATE OF job`;
  }

  private assertMember(room: ChatRoomDetails, userId: string) {
    const member = room.members.find(
      (candidate) => candidate.userId === userId,
    );
    if (!member || member.archivedAt) {
      throw new NotFoundException('Chat room not found.');
    }
    return member;
  }

  private async assertCanRead(
    room: ChatRoomDetails,
    userId: string,
    role: UserRole,
  ) {
    if (isStaffRole(role)) {
      await this.permissions.require(userId, ['chat.view']);
      return null;
    }
    const member = this.assertMember(room, userId);
    if (member.blockedAt) {
      throw new ForbiddenException('You are blocked from this chat room.');
    }
    return member;
  }

  private async assertCanWrite(
    room: ChatRoomDetails,
    userId: string,
    role: UserRole,
  ) {
    if (isStaffRole(role)) {
      await this.permissions.require(userId, ['chat.send']);
      return null;
    }
    const member = await this.assertCanRead(room, userId, role);
    if (room.status !== ChatRoomStatus.ACTIVE) {
      throw new ConflictException('This chat room is disabled.');
    }
    if (
      room.assignmentHistory.endedAt ||
      room.job.technicianId !== room.assignmentHistory.technicianId ||
      (room.job.status !== JobStatus.ASSIGNED &&
        room.job.status !== JobStatus.PAUSED)
    ) {
      throw new ConflictException(
        'This chat is not active for the current job assignment.',
      );
    }
    return member;
  }

  private async messageResponse(
    message: ChatMessageDetails,
    viewerId: string,
    isAdmin = false,
  ) {
    const hidden = message.isTombstone || (message.blockedAt && !isAdmin);
    const downloadUrl =
      !hidden && message.objectKey
        ? await this.storage.getDownloadUrl(
            message.objectKey,
            CHAT_MEDIA_DOWNLOAD_TTL_SECONDS,
          )
        : null;
    return {
      id: message.id,
      roomId: message.roomId,
      senderId: message.senderId,
      senderRole: message.senderRole,
      type: message.type,
      text: hidden ? null : message.text,
      fileName: hidden ? null : message.originalFileName,
      mimeType: hidden ? null : message.mimeType,
      sizeBytes: hidden ? null : message.sizeBytes,
      durationSeconds: hidden ? null : message.durationSeconds,
      waveform: hidden ? [] : message.waveform,
      payload: hidden ? null : message.payload,
      replyTo: hidden ? null : this.replyResponse(message.replyTo),
      reactions: hidden ? [] : message.reactions,
      deliveredAt: message.deliveredAt,
      downloadUrl,
      downloadPath:
        !hidden && message.objectKey
          ? `/api/v1/chat/rooms/${message.roomId}/messages/${message.id}/media`
          : null,
      isTombstone: message.isTombstone,
      isBlocked: Boolean(message.blockedAt),
      blockReason: isAdmin ? message.blockReason : null,
      editedAt: message.editedAt,
      deletedAt: message.deletedAt,
      createdAt: message.createdAt,
      readBy: message.reads.map((receipt) => ({
        userId: receipt.userId,
        readAt: receipt.readAt,
      })),
      readByOtherSide: message.reads.some(
        (receipt) =>
          receipt.userId !== message.senderId && receipt.userId !== viewerId,
      ),
      readByViewer: message.reads.some(
        (receipt) => receipt.userId === viewerId,
      ),
    };
  }

  /** What a message answers, short enough to show above it. */
  private replyResponse(target: ChatMessageDetails['replyTo']) {
    if (!target) return null;
    const hidden = target.isTombstone || Boolean(target.blockedAt);
    return {
      id: target.id,
      senderId: target.senderId,
      senderRole: target.senderRole,
      type: target.type,
      text: hidden ? null : (target.text?.slice(0, 200) ?? null),
      fileName: hidden ? null : target.originalFileName,
      isHidden: hidden,
    };
  }

  private roomResponse(
    room: ChatRoomDetails,
    viewerMember?: {
      id: string;
      userId: string;
      role: UserRole;
      blockedAt: Date | null;
      blockReason: string | null;
      archivedAt: Date | null;
    },
    isAdmin = false,
  ) {
    return {
      id: room.id,
      jobId: room.jobId,
      status: room.status,
      disabledAt: room.disabledAt,
      disabledReason: room.disabledReason,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      job: {
        id: room.job.id,
        status: room.job.status,
        workStatus: room.job.workStatus,
        workStatusReason: room.job.workStatusReason,
        completionConfirmationDueAt: room.job.completionConfirmationDueAt,
        cooperationStatus: room.job.cooperationStatus,
        cooperationConfirmations: {
          customerConfirmedAt: room.job.customerConfirmedAt,
          technicianConfirmedAt: room.job.technicianConfirmedAt,
        },
        description: room.job.description,
        service: room.job.serviceCategory?.name ?? room.job.otherServiceName,
        customer: room.job.customer,
        technician: room.assignmentHistory.technician?.user ?? null,
      },
      assignment: {
        id: room.assignmentHistory.id,
        endedAt: room.assignmentHistory.endedAt,
      },
      members: room.members.map((member) => ({
        userId: member.userId,
        role: member.role,
        blockedAt: member.blockedAt,
        ...(isAdmin ? { blockReason: member.blockReason } : {}),
      })),
      currentMember: viewerMember
        ? {
            blockedAt: viewerMember.blockedAt,
            archivedAt: viewerMember.archivedAt,
          }
        : undefined,
    };
  }

  private senderRole(role: UserRole): ChatSenderRole {
    if (isStaffRole(role)) return ChatSenderRole.ADMIN;
    if (role === UserRole.TECHNICIAN) return ChatSenderRole.TECHNICIAN;
    return ChatSenderRole.CUSTOMER;
  }

  private side(role: UserRole): 'customer' | 'technician' {
    return role === UserRole.CUSTOMER ? 'customer' : 'technician';
  }

  private async removeStoredObject(objectKey: string) {
    try {
      await this.storage.delete(objectKey);
    } catch (error) {
      this.logger.error(
        `Could not remove chat attachment ${objectKey}: ${this.errorMessage(error)}`,
      );
      throw error;
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
