import {
  ChatMessageType,
  ChatRoomStatus,
  ChatSenderRole,
  JobCooperationStatus,
  JobStatus,
  UserRole,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { JobsService } from '../jobs/jobs.service';
import { PushService } from '../notifications/push.service';
import { StorageService } from '../storage/storage.service';
import { ChatMediaConverter } from './chat-media-converter.service';
import { ChatRealtimeService } from './chat-realtime.service';
import { ChatService } from './chat.service';

const ownerId = 'customer-1';
const technicianUserId = 'technician-user-1';
const roomId = 'room-1';
const jobId = 'job-1';
const technicianProfileId = 'technician-profile-1';
const now = new Date();

function makeRoom(overrides: Record<string, unknown> = {}) {
  return {
    id: roomId,
    jobId,
    status: ChatRoomStatus.ACTIVE,
    disabledAt: null,
    disabledReason: null,
    createdAt: now,
    updatedAt: now,
    job: {
      id: jobId,
      customerId: ownerId,
      technicianId: technicianProfileId,
      status: JobStatus.ASSIGNED,
      cooperationStatus: JobCooperationStatus.PENDING,
      customerConfirmedAt: null,
      technicianConfirmedAt: null,
      description: 'Repair the water tap.',
      serviceCategory: { name: 'Plumbing' },
      otherServiceName: null,
      customer: { id: ownerId, fullName: 'Customer' },
    },
    assignmentHistory: {
      id: 'assignment-1',
      technicianId: technicianProfileId,
      endedAt: null,
      technician: {
        userId: technicianUserId,
        user: { id: technicianUserId, fullName: 'Technician' },
      },
    },
    members: [
      {
        id: 'owner-membership',
        userId: ownerId,
        role: UserRole.CUSTOMER,
        blockedAt: null,
        blockReason: null,
        archivedAt: null,
      },
      {
        id: 'technician-membership',
        userId: technicianUserId,
        role: UserRole.TECHNICIAN,
        blockedAt: null,
        blockReason: null,
        archivedAt: null,
      },
    ],
    ...overrides,
  };
}

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'message-1',
    roomId,
    senderId: ownerId,
    senderRole: ChatSenderRole.CUSTOMER,
    type: ChatMessageType.TEXT,
    text: 'Hello technician',
    objectKey: null,
    mimeType: null,
    originalFileName: null,
    sizeBytes: null,
    durationSeconds: null,
    editedAt: null,
    deletedAt: null,
    deletedById: null,
    isTombstone: false,
    blockedAt: null,
    blockedById: null,
    blockReason: null,
    createdAt: now,
    updatedAt: now,
    reads: [],
    reactions: [],
    replyTo: null,
    replyToId: null,
    waveform: [],
    payload: null,
    deliveredAt: null,
    ...overrides,
  };
}

function createHarness(room = makeRoom()) {
  const createdMessage = makeMessage();
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    chatRoom: {
      findUnique: jest.fn().mockResolvedValue(room),
      update: jest.fn().mockResolvedValue(room),
    },
    chatRoomMember: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'technician-membership',
        role: UserRole.TECHNICIAN,
      }),
      update: jest.fn().mockResolvedValue({
        roomId,
        userId: technicianUserId,
        role: UserRole.TECHNICIAN,
        blockedAt: now,
        blockReason: 'Policy review',
      }),
    },
    chatMessage: {
      create: jest.fn().mockResolvedValue(createdMessage),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    chatMessageRead: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn((work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
    chatRoom: { findUnique: jest.fn().mockResolvedValue(room) },
    chatRoomMember: {
      findMany: jest.fn().mockResolvedValue([
        {
          room,
          id: 'technician-membership',
          userId: technicianUserId,
          role: UserRole.TECHNICIAN,
          blockedAt: null,
          blockReason: null,
          archivedAt: null,
        },
      ]),
      update: jest.fn().mockResolvedValue({ id: 'owner-membership' }),
    },
    chatMessage: {
      findMany: jest.fn().mockResolvedValue([createdMessage]),
      findFirst: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    chatMessageReaction: { upsert: jest.fn(), deleteMany: jest.fn() },
    chatMessageHidden: { upsert: jest.fn() },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const storage = {
    getDownloadUrl: jest.fn().mockResolvedValue(null),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const jobs = {
    confirmCooperation: jest.fn().mockResolvedValue({ id: jobId }),
  };
  const realtime = {
    publish: jest.fn(),
    removeUserFromRoom: jest.fn().mockResolvedValue(undefined),
  };
  const permissions = { require: jest.fn().mockResolvedValue({}) };
  const converter = { prepare: jest.fn() };
  const push = { sendToUser: jest.fn().mockResolvedValue(undefined) };
  const service = new ChatService(
    prisma as unknown as PrismaService,
    storage as unknown as StorageService,
    audit as unknown as AuditService,
    jobs as unknown as JobsService,
    realtime as unknown as ChatRealtimeService,
    permissions as never,
    converter as unknown as ChatMediaConverter,
    push as unknown as PushService,
  );
  return {
    service,
    prisma,
    tx,
    audit,
    storage,
    jobs,
    realtime,
    createdMessage,
    permissions,
    push,
  };
}

describe('ChatService', () => {
  it('lists the accepted technician assignment chat for its member', async () => {
    const { service, prisma } = createHarness();
    prisma.$queryRaw.mockResolvedValue([
      {
        roomId,
        unreadCount: 2,
        firstUnreadMessageId: 'message-unread-1',
      },
    ]);

    await expect(service.listForMember(technicianUserId)).resolves.toEqual([
      expect.objectContaining({
        id: roomId,
        jobId,
        unreadCount: 2,
        firstUnreadMessageId: 'message-unread-1',
        job: expect.objectContaining({
          cooperationConfirmations: {
            customerConfirmedAt: null,
            technicianConfirmedAt: null,
          },
        }),
        members: expect.arrayContaining([
          expect.objectContaining({
            userId: technicianUserId,
            role: UserRole.TECHNICIAN,
          }),
        ]),
      }),
    ]);
    expect(prisma.chatRoomMember.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: technicianUserId, archivedAt: null, blockedAt: null },
      }),
    );
  });

  it('lists messages forward from an unread message when requested', async () => {
    const { service, prisma } = createHarness();
    prisma.chatMessage.findFirst.mockResolvedValue({ id: 'message-unread-1' });

    await service.listMessages(
      ownerId,
      UserRole.CUSTOMER,
      roomId,
      100,
      undefined,
      'message-unread-1',
    );

    expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: { id: 'message-unread-1' },
        skip: 0,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 100,
      }),
    );
  });

  it('lets either chat participant confirm cooperation and broadcasts progress', async () => {
    const { service, jobs, realtime } = createHarness();
    jobs.confirmCooperation.mockResolvedValue({
      id: jobId,
      bookingPayment: { amount: 100 },
    });

    await service.confirmCooperation(technicianUserId, roomId);

    expect(jobs.confirmCooperation).toHaveBeenCalledWith(
      technicianUserId,
      jobId,
      'technician',
    );
    expect(realtime.publish).toHaveBeenCalledWith(roomId, 'chat:job:updated', {
      id: jobId,
    });
  });

  it('checks staff send access before writing, and rechecks media read access', async () => {
    const { service, tx, permissions, storage } = createHarness();
    permissions.require.mockRejectedValue(new Error('Permission revoked'));
    await expect(
      service.postText('staff', UserRole.SUPPORT, roomId, 'hello'),
    ).rejects.toThrow('Permission revoked');
    expect(permissions.require).toHaveBeenCalledWith('staff', ['chat.send']);
    expect(tx.chatMessage.create).not.toHaveBeenCalled();
    await expect(
      service.downloadMedia('staff', UserRole.ACCOUNTANT, roomId, 'message-1'),
    ).rejects.toThrow('Permission revoked');
    expect(permissions.require).toHaveBeenCalledWith('staff', ['chat.view']);
    expect(storage.getDownloadUrl).not.toHaveBeenCalled();
  });
  it('persists and broadcasts a message from an assigned room participant', async () => {
    const { service, tx, audit, realtime } = createHarness();

    await expect(
      service.postText(
        ownerId,
        UserRole.CUSTOMER,
        roomId,
        '  Hello technician  ',
      ),
    ).resolves.toMatchObject({
      id: 'message-1',
      text: 'Hello technician',
      readByOtherSide: false,
    });

    expect(tx.chatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          roomId,
          senderId: ownerId,
          type: ChatMessageType.TEXT,
          text: 'Hello technician',
        }),
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CHAT_MESSAGE_SENT' }),
      tx,
    );
    expect(realtime.publish).toHaveBeenCalledWith(
      roomId,
      'chat:message:new',
      expect.objectContaining({ id: 'message-1' }),
    );
  });

  it('alerts the phone of the other member, not the sender', async () => {
    const { service, push } = createHarness();
    await service.postText(ownerId, UserRole.CUSTOMER, roomId, 'Hello');

    expect(push.sendToUser).toHaveBeenCalledTimes(1);
    expect(push.sendToUser).toHaveBeenCalledWith(technicianUserId, {
      title: 'Customer',
      body: 'Hello technician',
      data: {
        type: 'CONVERSATION_MESSAGE',
        jobId,
        roomId,
        messageId: 'message-1',
      },
    });
  });

  it('does not alert members who are blocked from the chat', async () => {
    const room = makeRoom();
    room.members[1].blockedAt = now as never;
    const { service, push } = createHarness(room);
    await service.postText(ownerId, UserRole.CUSTOMER, roomId, 'Hello');
    expect(push.sendToUser).not.toHaveBeenCalled();
  });

  it('does not alert anyone when the message is refused', async () => {
    const { service, push } = createHarness(
      makeRoom({ status: ChatRoomStatus.DISABLED }),
    );
    await expect(
      service.postText(ownerId, UserRole.CUSTOMER, roomId, 'Hello'),
    ).rejects.toThrow();
    expect(push.sendToUser).not.toHaveBeenCalled();
  });

  it('labels administrative replies so participants can identify the sender', async () => {
    const adminMessage = makeMessage({
      id: 'admin-message',
      senderId: 'admin-1',
      senderRole: ChatSenderRole.ADMIN,
      type: ChatMessageType.SYSTEM,
      text: 'Fundi is checking on this job.',
    });
    const { service, prisma, tx, realtime } = createHarness();
    tx.chatMessage.create.mockResolvedValue(adminMessage);
    prisma.chatMessage.findMany.mockResolvedValue([adminMessage]);

    await expect(
      service.postText(
        'admin-1',
        UserRole.ADMIN,
        roomId,
        'Fundi is checking on this job.',
      ),
    ).resolves.toMatchObject({
      senderId: 'admin-1',
      senderRole: ChatSenderRole.ADMIN,
      text: 'Fundi is checking on this job.',
    });
    expect(tx.chatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          senderId: 'admin-1',
          senderRole: ChatSenderRole.ADMIN,
          type: ChatMessageType.SYSTEM,
        }),
      }),
    );
    expect(realtime.publish).toHaveBeenCalledWith(
      roomId,
      'chat:message:new',
      expect.objectContaining({ senderRole: ChatSenderRole.ADMIN }),
    );

    await expect(
      service.listMessages(ownerId, UserRole.CUSTOMER, roomId, 100),
    ).resolves.toMatchObject({
      items: [
        expect.objectContaining({
          senderRole: ChatSenderRole.ADMIN,
          text: 'Fundi is checking on this job.',
        }),
      ],
    });
  });

  it('rejects member messages after the room is disabled', async () => {
    const disabledRoom = makeRoom({ status: ChatRoomStatus.DISABLED });
    const { service, tx } = createHarness(disabledRoom);

    await expect(
      service.postText(ownerId, UserRole.CUSTOMER, roomId, 'Hello'),
    ).rejects.toThrow('This chat room is disabled.');
    expect(tx.chatMessage.create).not.toHaveBeenCalled();
  });

  it('lets a sender correct a seen message for 15 minutes, not longer', async () => {
    const seen = [{ userId: technicianUserId, readAt: now }];
    const { service, tx } = createHarness();
    const edit = () =>
      service.editText(
        ownerId,
        UserRole.CUSTOMER,
        roomId,
        'message-1',
        'Updated',
      );
    tx.chatMessage.findFirst.mockResolvedValue(
      makeMessage({ reads: seen, createdAt: new Date() }),
    );
    tx.chatMessage.update.mockResolvedValue(
      makeMessage({ reads: seen, text: 'Updated' }),
    );
    await expect(edit()).resolves.toMatchObject({ text: 'Updated' });

    tx.chatMessage.update.mockClear();
    tx.chatMessage.findFirst.mockResolvedValue(
      makeMessage({ createdAt: new Date(Date.now() - 16 * 60_000) }),
    );
    await expect(edit()).rejects.toThrow('for 15 minutes');
    expect(tx.chatMessage.update).not.toHaveBeenCalled();
  });

  it('answers a message of the same room and shows it above the reply', async () => {
    const { service, tx } = createHarness();
    tx.chatMessage.findFirst.mockResolvedValueOnce({ id: 'message-0' });
    tx.chatMessage.create.mockResolvedValue(
      makeMessage({
        replyTo: {
          id: 'message-0',
          senderId: technicianUserId,
          senderRole: ChatSenderRole.TECHNICIAN,
          type: ChatMessageType.TEXT,
          text: 'Which floor?',
          originalFileName: null,
          isTombstone: false,
          blockedAt: null,
        },
      }),
    );
    await expect(
      service.postText(ownerId, UserRole.CUSTOMER, roomId, '3', 'message-0'),
    ).resolves.toMatchObject({
      replyTo: { id: 'message-0', text: 'Which floor?', isHidden: false },
    });
    expect(tx.chatMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToId: 'message-0' }),
      }),
    );

    tx.chatMessage.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.postText(ownerId, UserRole.CUSTOMER, roomId, '3', 'elsewhere'),
    ).rejects.toThrow('gone');
  });

  it('tells the sender when their messages reach the other device, once', async () => {
    const { service, prisma, realtime } = createHarness();
    prisma.chatMessage.findFirst.mockResolvedValue({ createdAt: now });
    await service.markDelivered(
      technicianUserId,
      UserRole.TECHNICIAN,
      roomId,
      'message-1',
    );
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          senderId: { not: technicianUserId },
          deliveredAt: null,
        }),
      }),
    );
    expect(realtime.publish).toHaveBeenCalledWith(
      roomId,
      'chat:message:delivered',
      expect.objectContaining({ messageId: 'message-1' }),
    );
    realtime.publish.mockClear();
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 0 });
    await service.markDelivered(
      technicianUserId,
      UserRole.TECHNICIAN,
      roomId,
      'message-1',
    );
    expect(realtime.publish).not.toHaveBeenCalled();
  });

  it('shares a place and a contact with text for older apps', async () => {
    const { service, tx } = createHarness();
    await service.postLocation(ownerId, UserRole.CUSTOMER, roomId, {
      latitude: -1.95,
      longitude: 30.06,
      name: 'Home',
    });
    await service.postContact(ownerId, UserRole.CUSTOMER, roomId, {
      name: 'Aline',
      phoneNumbers: ['+250 788 000 000 '],
    });
    const sent = tx.chatMessage.create.mock.calls.map(([call]) => call.data);
    expect(sent[0]).toMatchObject({
      type: ChatMessageType.LOCATION,
      payload: { latitude: -1.95, longitude: 30.06, name: 'Home' },
      text: expect.stringContaining('query=-1.95,30.06'),
    });
    expect(sent[1]).toMatchObject({
      type: ChatMessageType.CONTACT,
      payload: { name: 'Aline', phoneNumbers: ['+250 788 000 000'] },
      text: 'Aline\n+250 788 000 000',
    });
  });

  it('does not let administrator inspection create a member read receipt', async () => {
    const { service, prisma, tx } = createHarness();

    await expect(
      service.markRead('admin-1', UserRole.ADMIN, roomId, 'message-1'),
    ).rejects.toThrow('Administrators cannot create member read receipts.');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.chatMessageRead.createMany).not.toHaveBeenCalled();
  });

  it('removes a blocked member from connected realtime room sockets', async () => {
    const { service, realtime } = createHarness();

    await service.setMemberBlocked(
      'admin-1',
      roomId,
      technicianUserId,
      true,
      'Policy review',
    );

    expect(realtime.removeUserFromRoom).toHaveBeenCalledWith(
      technicianUserId,
      roomId,
    );
  });
});
