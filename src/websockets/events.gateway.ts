import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Namespace, Socket } from 'socket.io';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../database/prisma.service';
import {
  DEV_ACCESS_SECRET_FALLBACK,
  getRequiredSecret,
} from '../common/crypto/jwt-secrets';
import { ADMIN_ACCESS_COOKIE } from '../auth/admin-cookies';
import { isStaffRole } from '../staff/staff-roles';
import { StaffAccessEventsService } from '../staff/staff-access-events.service';
import { PermissionsService } from '../staff/permissions.service';
import { PermissionKey } from '../staff/permission-catalog';

const TECHNICIAN_LIST_PREFIX = 'technician-list:';

@WebSocketGateway({
  namespace: '/events',
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Namespace;

  private readonly logger = new Logger(EventsGateway.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly accessEvents: StaffAccessEventsService,
    private readonly permissions: PermissionsService,
  ) {}

  afterInit(namespace: Namespace) {
    this.accessEvents.bind(namespace, (id) => this.userRoom(id));
  }

  async handleConnection(client: Socket) {
    this.logger.log(`Client connected: ${client.id}`);
    const cookieToken = this.adminAccessCookie(client.handshake.headers.cookie);
    const token =
      cookieToken ??
      client.handshake.auth?.accessToken ??
      this.bearerToken(client.handshake.headers.authorization);
    if (typeof token !== 'string' || !token) return;
    try {
      const payload = await this.jwt.verifyAsync<{
        sub: string;
        sid: string;
        typ?: string;
        role?: string;
      }>(token, {
        secret: getRequiredSecret(
          this.config,
          'jwt.accessSecret',
          DEV_ACCESS_SECRET_FALLBACK,
        ),
      });
      // Only access tokens are accepted here, never a refresh token presented as one.
      if (!payload.sub || !payload.sid || payload.typ !== 'access') return;
      const session = await this.prisma.refreshToken.findUnique({
        where: { sessionId: payload.sid },
        select: { userId: true, expiresAt: true },
      });
      if (
        !session ||
        session.userId !== payload.sub ||
        session.expiresAt.getTime() <= Date.now()
      ) {
        return;
      }
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, role: true, status: true },
      });
      if (!user || user.status !== 'ACTIVE') {
        return;
      }
      if (
        isStaffRole(user.role) !== !!cookieToken ||
        isStaffRole(payload.role) !== !!cookieToken
      )
        return;
      await client.join(this.userRoom(user.id));
      if (user.role === 'TECHNICIAN') {
        await client.join(this.technicianRoom(user.id));
      }
    } catch (error) {
      this.logger.debug(
        `Socket client ${client.id} did not authenticate for job events: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('ping')
  handlePing(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: unknown,
  ): string {
    this.logger.log(`Ping received from ${client.id}: ${JSON.stringify(data)}`);
    return 'pong';
  }

  /**
   * Follows who can take a job in one service while a client chooses a
   * technician; a new service replaces the last one. Needs no sign-in: the same
   * availability is already public through GET /api/v1/public/technicians.
   */
  @SubscribeMessage('technicians:watch')
  async watchTechnicians(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { serviceCategoryId?: unknown } | undefined,
  ) {
    await this.unwatchTechnicians(client);
    const categoryId = body?.serviceCategoryId;
    if (!isUUID(categoryId)) return { watching: false };
    await client.join(this.technicianListRoom(categoryId as string));
    return { watching: true };
  }

  @SubscribeMessage('technicians:unwatch')
  async unwatchTechnicians(@ConnectedSocket() client: Socket) {
    const lists = [...client.rooms].filter((room) =>
      room.startsWith(TECHNICIAN_LIST_PREFIX),
    );
    await Promise.all(lists.map((room) => client.leave(room)));
    return { watching: false };
  }

  /**
   * Tells everyone choosing from this technician's services that they can or
   * can no longer take a job. Call it after the change is committed: it reads
   * the saved state. Best effort, as the app also refreshes on its own.
   */
  async technicianAvailabilityChanged(technicianId: string): Promise<void> {
    try {
      const profile = await this.prisma.technicianProfile.findUnique({
        where: { id: technicianId },
        select: {
          availabilityStatus: true,
          verificationStatus: true,
          user: { select: { status: true } },
          categories: {
            where: { status: 'APPROVED', categoryId: { not: null } },
            select: { categoryId: true },
          },
        },
      });
      if (!profile?.categories.length || !this.server) return;
      this.server
        .to(
          profile.categories.map(({ categoryId }) =>
            this.technicianListRoom(categoryId!),
          ),
        )
        .emit('technicians:availability', {
          technicianId,
          available:
            profile.availabilityStatus === 'ONLINE' &&
            profile.verificationStatus === 'APPROVED' &&
            profile.user.status === 'ACTIVE',
        });
    } catch (error) {
      this.logger.warn(
        `Could not announce the availability of technician ${technicianId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  notifyTechnician(userId: string, event: string, data: unknown) {
    if (!this.server) {
      this.logger.warn(
        `Cannot emit ${event}; Socket.IO server is not initialized.`,
      );
      return;
    }
    this.server.to(this.technicianRoom(userId)).emit(event, data);
  }

  notifyUser(userId: string, event: string, data: unknown) {
    if (!this.server) {
      this.logger.warn(
        `Cannot emit ${event}; Socket.IO server is not initialized.`,
      );
      return;
    }
    this.server.to(this.userRoom(userId)).emit(event, data);
  }

  async notifyStaff(
    userId: string,
    event: string,
    data: unknown,
    required: PermissionKey[],
  ) {
    try {
      await this.permissions.require(userId, required);
      this.notifyUser(userId, event, data);
    } catch {
      // Access may have changed after the recipient query.
    }
  }

  private technicianListRoom(categoryId: string) {
    return `${TECHNICIAN_LIST_PREFIX}${categoryId}`;
  }

  private technicianRoom(userId: string) {
    return `technician:${userId}`;
  }

  private userRoom(userId: string) {
    return `user:${userId}`;
  }

  private bearerToken(authorization?: string) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization ?? '');
    return match?.[1];
  }

  private adminAccessCookie(header?: string) {
    const cookie = header
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${ADMIN_ACCESS_COOKIE}=`));
    if (!cookie) return undefined;
    try {
      return (
        decodeURIComponent(cookie.slice(ADMIN_ACCESS_COOKIE.length + 1)) ||
        undefined
      );
    } catch {
      return undefined;
    }
  }
}
