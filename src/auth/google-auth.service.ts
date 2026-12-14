import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AuthService } from './auth.service';
import { FirebaseIdentityService } from './firebase-identity.service';

@Injectable()
export class GoogleAuthService {
  private readonly logger = new Logger(GoogleAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly firebase: FirebaseIdentityService,
    private readonly auth: AuthService,
  ) {}

  async login(idToken: string, deviceId?: string) {
    const identity = await this.firebase.verifyIdToken(idToken);
    const user = await this.prisma.user.findUnique({
      where: { firebaseUid: identity.uid },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException(
        'No Fundi account is linked to this Google account. If you already have a Fundi account, sign in to it and link Google from your profile.',
      );
    }

    return this.auth.issueUserSession(user.id, deviceId);
  }

  async register(
    input: {
      idToken: string;
      fullName: string;
      phoneNumber?: string | null;
    },
    deviceId?: string,
  ) {
    const identity = await this.firebase.verifyIdToken(input.idToken);
    const existing = await this.prisma.user.findUnique({
      where: { firebaseUid: identity.uid },
      select: { id: true },
    });
    if (existing) {
      return this.auth.issueUserSession(existing.id, deviceId);
    }

    try {
      return await this.auth.registerGoogleUser(
        {
          firebaseUid: identity.uid,
          email:
            identity.email_verified && identity.email
              ? identity.email.toLowerCase()
              : null,
          fullName: input.fullName.trim(),
          phoneNumber: input.phoneNumber ?? null,
        },
        deviceId,
      );
    } catch (error) {
      await this.compensateFirebaseIdentity(identity.uid);
      if (this.isPrismaUniqueConstraintError(error)) {
        throw new ConflictException(
          'An account with this phone number or email already exists. Sign in to the existing account and link Google from your profile.',
        );
      }
      throw error;
    }
  }

  private async compensateFirebaseIdentity(uid: string): Promise<void> {
    try {
      await this.firebase.deleteUser(uid);
    } catch (error) {
      this.logger.error(
        `Could not roll back Firebase identity ${uid} after database registration failed.`,
        error instanceof Error ? error.stack : undefined,
      );
      try {
        await this.prisma.firebaseAccountDeletion.upsert({
          where: { firebaseUid: uid },
          create: { firebaseUid: uid },
          update: { nextAttemptAt: new Date(), lastError: null },
        });
      } catch (queueError) {
        this.logger.error(
          `Could not queue Firebase identity ${uid} for deletion retry.`,
          queueError instanceof Error ? queueError.stack : undefined,
        );
      }
    }
  }

  private isPrismaUniqueConstraintError(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'P2002'
    );
  }
}
