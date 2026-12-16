import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { hash } from 'bcrypt';
import { ConfigService } from '@nestjs/config';
import { StorageService } from '../storage/storage.service';
import { AuditService } from '../audit/audit.service';
import { StaffAccountPolicyService } from '../staff/staff-account-policy.service';
import { StaffAccessEventsService } from '../staff/staff-access-events.service';
import { PermissionsService } from '../staff/permissions.service';
import { isStaffRole, STAFF_ROLES } from '../staff/staff-roles';
import { PrismaService } from '../database/prisma.service';
import { FirebaseAccountDeletionService } from './firebase-account-deletion.service';
import { FirebaseIdentityService } from '../auth/firebase-identity.service';
import {
  JobStatus,
  Prisma,
  UserRole,
  UserStatus,
  VerificationStatus,
} from '@prisma/client';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_LIMIT,
  ListUsersQueryDto,
  MAX_PAGE_LIMIT,
} from './dto/list-users-query.dto';

// The only user fields any API response may carry. Credential hashes and TOTP
// secrets are deliberately absent: every route here returns the service result
// directly. Listed one field at a time so new user columns are excluded by
// default rather than leaked until someone remembers to strip them.
const USER_RESPONSE_SELECT = {
  id: true,
  email: true,
  phoneNumber: true,
  fullName: true,
  avatarUrl: true,
  role: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

const ALLOWED_AVATAR_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

@Injectable()
export class UsersService {
  private readonly passwordBcryptRounds: number;

  constructor(
    private prisma: PrismaService,
    private readonly policy: StaffAccountPolicyService,
    private readonly permissions: PermissionsService,
    private readonly audit: AuditService,
    private readonly events: StaffAccessEventsService,
    private readonly firebaseAccountDeletion: FirebaseAccountDeletionService,
    private readonly firebaseIdentity: FirebaseIdentityService,
    private readonly configService: ConfigService,
    @Optional() private readonly storage?: StorageService,
  ) {
    this.passwordBcryptRounds = this.configService.get<number>(
      'auth.passwordBcryptRounds',
      12,
    );
  }

  // Creates an account using admin-supplied role and status values.
  async create(input: CreateUserDto, actorId: string) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.policy.lock(tx);
        if (isStaffRole(input.role)) {
          await this.permissions.requireSuperAdmin(actorId, tx);
          if (!input.email)
            throw new BadRequestException(
              'Staff accounts require an email address.',
            );
        } else await this.permissions.require(actorId, ['users.manage'], tx);
        const passwordHash =
          input.password && isStaffRole(input.role)
            ? await hash(input.password, this.passwordBcryptRounds)
            : undefined;
        const user = await tx.user.create({
          data: {
            fullName: input.fullName.trim(),
            phoneNumber: input.phoneNumber,
            email: input.email || null,
            role: input.role || UserRole.CUSTOMER,
            status: input.status || UserStatus.ACTIVE,
            ...(passwordHash ? { passwordHash } : {}),
          },
          select: USER_RESPONSE_SELECT,
        });
        await this.audit.log(
          {
            entityType: 'User',
            entityId: user.id,
            actorId,
            action: 'USER_CREATED',
            toStatus: user.role,
          },
          tx,
        );
        return user;
      });
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  // Returns one page of accounts for administrator listing. Role, status, and
  // search filters are applied inside the database query, which also counts the
  // matching rows so pagination metadata stays accurate.
  async findAll(query: ListUsersQueryDto = {}, actorId?: string) {
    const page = query.page ?? DEFAULT_PAGE;
    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    this.assertListQueryIsValid(query, page, limit);

    const where: Prisma.UserWhereInput = {
      AND: [this.buildListWhere(query), await this.visibleAccounts(actorId)],
    };
    const [total, data] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: USER_RESPONSE_SELECT,
      }),
    ]);

    return {
      data,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // Matches phone, full-name, and email fragments, retaining all duplicate-name results.
  async search(query: string, actorId?: string) {
    if (!query?.trim())
      throw new BadRequestException('Search query must not be empty.');
    return this.prisma.user.findMany({
      where: {
        AND: [
          { OR: this.buildSearchClauses(query.trim()) },
          await this.visibleAccounts(actorId),
        ],
      },
      orderBy: [{ fullName: 'asc' }, { createdAt: 'desc' }],
      select: USER_RESPONSE_SELECT,
    });
  }

  // Finds a user by ID and returns a clear not-found response when absent.
  async getById(id: string, actorId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: USER_RESPONSE_SELECT,
    });
    if (!user) throw new NotFoundException(`User with ID ${id} was not found.`);
    if (actorId && isStaffRole(user.role))
      await this.permissions.require(actorId, ['staff.view']);
    return user;
  }

  // Finds a user by unique email and returns a clear not-found response.
  async getByEmail(email: string, actorId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: USER_RESPONSE_SELECT,
    });
    if (!user)
      throw new NotFoundException(`User with email ${email} was not found.`);
    if (actorId && isStaffRole(user.role))
      await this.permissions.require(actorId, ['staff.view']);
    return user;
  }

  // Updates administrator-managed fields, including role and status.
  async update(id: string, input: UpdateUserDto, actorId?: string) {
    if (
      input.role !== undefined &&
      !Object.values(UserRole).includes(input.role)
    )
      throw new BadRequestException('A valid role is required.');
    if (
      input.status !== undefined &&
      !Object.values(UserStatus).includes(input.status)
    )
      throw new BadRequestException('A valid account status is required.');
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const before = await this.policy.authorize(tx, actorId, id, input);
        const user = await tx.user.update({
          where: { id },
          data: {
            ...(input.fullName !== undefined && {
              fullName: input.fullName.trim(),
            }),
            ...(input.phoneNumber !== undefined && {
              phoneNumber: input.phoneNumber,
            }),
            ...(input.email !== undefined && { email: input.email || null }),
            ...(input.role !== undefined && { role: input.role }),
            ...(input.status !== undefined && { status: input.status }),
          },
          select: USER_RESPONSE_SELECT,
        });
        if (
          input.role &&
          isStaffRole(input.role) !== isStaffRole(before.role)
        ) {
          await tx.refreshToken.deleteMany({ where: { userId: id } });
        }
        if (
          input.role &&
          input.role !== before.role &&
          (input.role === UserRole.SUPER_ADMIN ||
            before.role === UserRole.SUPER_ADMIN ||
            !isStaffRole(input.role) ||
            !isStaffRole(before.role))
        ) {
          await tx.staffPermission.deleteMany({ where: { userId: id } });
        }
        await this.audit.log(
          {
            entityType: 'User',
            entityId: id,
            actorId,
            action: 'USER_UPDATED',
            metadata: {
              previousRole: before.role,
              role: user.role,
              previousStatus: before.status,
              status: user.status,
            },
          },
          tx,
        );
        return user;
      });
      this.events.invalidate(id);
      return result;
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  // Updates account-owned fields only, so callers cannot change role or status.
  async updateAccount(id: string, input: UpdateAccountDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.policy.authorize(tx, undefined, id, input);
        return tx.user.update({
          where: { id },
          data: {
            ...(input.fullName !== undefined && {
              fullName: input.fullName.trim(),
            }),
            ...(input.phoneNumber !== undefined && {
              phoneNumber: input.phoneNumber,
            }),
            ...(input.email !== undefined && { email: input.email || null }),
          },
          select: USER_RESPONSE_SELECT,
        });
      });
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  async linkGoogleAccount(userId: string, idToken: string) {
    const identity = await this.firebaseIdentity.verifyIdToken(idToken);
    if (!identity.email || identity.email_verified !== true) {
      throw new BadRequestException(
        'Use a Google account with a verified email address.',
      );
    }

    const verifiedEmail = identity.email.toLowerCase();
    try {
      await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, firebaseUid: true },
        });
        if (!user) throw new NotFoundException('User account not found.');

        if (user.firebaseUid === identity.uid) return;
        if (user.firebaseUid) {
          throw new ConflictException(
            'A different Google account is already linked to this Fundi account.',
          );
        }
        if (user.email?.toLowerCase() !== verifiedEmail) {
          throw new ConflictException(
            'The verified Google email must match the email saved on your Fundi profile.',
          );
        }

        const linkedUser = await tx.user.findUnique({
          where: { firebaseUid: identity.uid },
          select: { id: true },
        });
        if (linkedUser && linkedUser.id !== userId) {
          throw new ConflictException(
            'This Google account is already linked to a different Fundi account.',
          );
        }

        await tx.user.update({
          where: { id: userId },
          data: { firebaseUid: identity.uid },
        });
      });
      return { googleLinked: true, email: verifiedEmail };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'This Google account is already linked to a different Fundi account.',
        );
      }
      throw error;
    }
  }

  async getTechnicianEligibility(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        technicianProfile: {
          select: { verificationStatus: true },
        },
      },
    });
    if (!user) throw new NotFoundException('User account not found.');
    const registered = user.technicianProfile !== null;
    const approved =
      user.technicianProfile?.verificationStatus ===
      VerificationStatus.APPROVED;
    return {
      role: user.role,
      technicianRegistered: registered,
      technicianVerificationStatus:
        user.technicianProfile?.verificationStatus ?? null,
      technicianApproved: approved,
      canSwitchToTechnician: user.role === UserRole.CUSTOMER && approved,
    };
  }

  async switchRole(userId: string, targetRole: UserRole) {
    return this.prisma.$transaction(async (tx) => {
      await this.policy.authorize(tx, undefined, userId, { role: targetRole });
      if (
        ![UserRole.CUSTOMER, UserRole.TECHNICIAN].includes(
          targetRole as 'CUSTOMER' | 'TECHNICIAN',
        )
      ) {
        throw new ForbiddenException(
          'Only customer and technician mode can be selected.',
        );
      }
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true },
      });
      if (!user) throw new NotFoundException('User account not found.');
      if (user.role === targetRole) {
        return { role: user.role, changed: false };
      }

      const profile = await tx.technicianProfile.findUnique({
        where: { userId },
        select: { id: true, verificationStatus: true },
      });
      if (targetRole === UserRole.TECHNICIAN) {
        if (!profile) {
          throw new ConflictException(
            'Register as a technician before switching to technician mode.',
          );
        }
        if (profile.verificationStatus !== VerificationStatus.APPROVED) {
          throw new ConflictException(
            'Your technician profile must be approved by an administrator before switching to technician mode.',
          );
        }
      } else if (profile) {
        await tx.$queryRaw`
          SELECT "id" FROM "technician_profiles"
          WHERE "id" = ${profile.id}
          FOR UPDATE`;
        const activeJobs = await tx.job.count({
          where: {
            technicianId: profile.id,
            status: { in: [JobStatus.ASSIGNED, JobStatus.PAUSED] },
          },
        });
        if (activeJobs > 0) {
          throw new ConflictException(
            'You cannot switch to customer mode while you have active technician jobs.',
          );
        }
      }

      const updated = await tx.user.update({
        where: { id: userId },
        data: { role: targetRole },
        select: { role: true },
      });
      return { role: updated.role, changed: true };
    });
  }

  // Changes only active/inactive state through the dedicated admin route.
  async updateStatus(id: string, status: UserStatus, actorId?: string) {
    if (!Object.values(UserStatus).includes(status)) {
      throw new BadRequestException(
        `The status must be one of: ${Object.values(UserStatus).join(', ')}.`,
      );
    }
    return this.update(id, { status }, actorId);
  }

  // Deletes a user's account and cascades associated OTP and refresh records.
  async delete(id: string, actorId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, firebaseUid: true },
    });
    if (!user) throw new NotFoundException(`User with ID ${id} was not found.`);

    await this.prisma.$transaction(async (tx) => {
      await this.policy.authorize(tx, actorId, id, { delete: true });
      if (user.firebaseUid) {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtext(${user.firebaseUid}))`;
        await tx.firebaseAccountDeletion.upsert({
          where: { firebaseUid: user.firebaseUid },
          create: { firebaseUid: user.firebaseUid },
          update: { nextAttemptAt: new Date(), lastError: null },
        });
      }
      await tx.user.delete({ where: { id } });
      await this.audit.log(
        { entityType: 'User', entityId: id, actorId, action: 'USER_DELETED' },
        tx,
      );
    });
    this.events.invalidate(id);
    const firebaseDeleted = user.firebaseUid
      ? await this.firebaseAccountDeletion.processUid(user.firebaseUid)
      : true;
    return {
      message: 'User deleted successfully.',
      firebaseDeletion: firebaseDeleted === false ? 'pending' : 'complete',
    };
  }

  // Deletes the currently authenticated user's own account.
  async deleteAccount(id: string) {
    return this.delete(id);
  }

  // Validates listing input so invalid values fail with a 400 before any query runs.
  private assertListQueryIsValid(
    query: ListUsersQueryDto,
    page: number,
    limit: number,
  ): void {
    if (!Number.isInteger(page) || page < DEFAULT_PAGE) {
      throw new BadRequestException(
        'The page query parameter must be an integer of 1 or more.',
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
      throw new BadRequestException(
        `The limit query parameter must be an integer between 1 and ${MAX_PAGE_LIMIT}.`,
      );
    }
    if (
      query.role !== undefined &&
      !Object.values(UserRole).includes(query.role)
    ) {
      throw new BadRequestException(
        `The role query parameter must be one of: ${Object.values(UserRole).join(', ')}.`,
      );
    }
    if (
      query.status !== undefined &&
      !Object.values(UserStatus).includes(query.status)
    ) {
      throw new BadRequestException(
        `The status query parameter must be one of: ${Object.values(UserStatus).join(', ')}.`,
      );
    }
    if (
      query.search !== undefined &&
      (typeof query.search !== 'string' || !query.search.trim())
    ) {
      throw new BadRequestException('Search query must not be empty.');
    }
  }

  // Applies the optional role, status, and search filters to one where clause.
  private buildListWhere(query: ListUsersQueryDto): Prisma.UserWhereInput {
    const search = query.search?.trim();
    return {
      ...(query.role !== undefined && { role: query.role }),
      ...(query.status !== undefined && { status: query.status }),
      ...(search !== undefined && { OR: this.buildSearchClauses(search) }),
    };
  }

  private async visibleAccounts(
    actorId?: string,
  ): Promise<Prisma.UserWhereInput> {
    if (
      actorId &&
      (await this.permissions.access(actorId)).permissions.includes(
        'staff.view',
      )
    )
      return {};
    return { role: { notIn: STAFF_ROLES } };
  }

  // Shared substring clauses so listing search and /users/search behave the same.
  private buildSearchClauses(search: string): Prisma.UserWhereInput[] {
    return [
      { fullName: { contains: search, mode: 'insensitive' } },
      { phoneNumber: { contains: search } },
      { email: { contains: search, mode: 'insensitive' } },
    ];
  }

  async uploadAvatar(
    userId: string,
    file: { buffer: Buffer; mimetype: string; size: number } | undefined,
  ) {
    if (!file || !file.buffer?.length) {
      throw new BadRequestException('Please choose an image to upload.');
    }
    if (file.size > MAX_AVATAR_BYTES) {
      throw new BadRequestException('Profile photo must be 5 MB or smaller.');
    }
    const mime = (file.mimetype || '').toLowerCase();
    const ext = ALLOWED_AVATAR_TYPES[mime];
    if (!ext) {
      throw new BadRequestException(
        'Profile photo must be a JPEG, PNG, or WebP image.',
      );
    }
    if (!this.storage) {
      throw new BadRequestException('File storage is not configured.');
    }

    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, avatarStorageKey: true },
    });
    if (!existing) throw new NotFoundException('User not found.');
    if (existing.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('The account is no longer active.');
    }

    const key = `avatars/${userId}-${Date.now()}.${ext}`;
    await this.storage.put(key, file.buffer, mime);
    const avatarUrl = `/api/v1/users/${userId}/avatar?v=${Date.now()}`;

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarUrl,
        avatarStorageKey: key,
        avatarMimeType: mime,
      },
      select: USER_RESPONSE_SELECT,
    });

    if (existing.avatarStorageKey && existing.avatarStorageKey !== key) {
      this.storage.delete(existing.avatarStorageKey).catch(() => undefined);
    }

    return updated;
  }

  async deleteAvatar(userId: string) {
    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, avatarStorageKey: true },
    });
    if (!existing) throw new NotFoundException('User not found.');
    if (existing.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('The account is no longer active.');
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        avatarUrl: null,
        avatarStorageKey: null,
        avatarMimeType: null,
      },
      select: USER_RESPONSE_SELECT,
    });

    if (existing.avatarStorageKey && this.storage) {
      this.storage.delete(existing.avatarStorageKey).catch(() => undefined);
    }

    return updated;
  }

  async getAvatarFile(
    userId: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!this.storage) {
      throw new NotFoundException('Avatar not found.');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { avatarStorageKey: true, avatarMimeType: true },
    });
    if (!user?.avatarStorageKey) {
      throw new NotFoundException('Avatar not found.');
    }
    const buffer = await this.storage.get(user.avatarStorageKey);
    return {
      buffer,
      mimeType: user.avatarMimeType || 'image/jpeg',
    };
  }

  // Converts database uniqueness violations into actionable API errors.
  private handleWriteError(error: unknown): never {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new ConflictException(
        'A user with this phone number or email already exists.',
      );
    }
    throw error;
  }
}
