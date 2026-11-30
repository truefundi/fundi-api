import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { FirebaseIdentityService } from '../auth/firebase-identity.service';

const RETRY_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

@Injectable()
export class FirebaseAccountDeletionService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(FirebaseAccountDeletionService.name);
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly firebase: FirebaseIdentityService,
  ) {}

  onModuleInit() {
    this.retryTimer = setInterval(() => {
      void this.processPending().catch((error: unknown) => {
        this.logger.error(
          'Failed to process pending Firebase account deletions.',
          error instanceof Error ? error.stack : undefined,
        );
      });
    }, RETRY_INTERVAL_MS);
    this.retryTimer.unref();
    void this.processPending().catch((error: unknown) => {
      this.logger.error(
        'Failed to process pending Firebase account deletions.',
        error instanceof Error ? error.stack : undefined,
      );
    });
  }

  onModuleDestroy() {
    if (this.retryTimer) clearInterval(this.retryTimer);
  }

  async processUid(firebaseUid: string): Promise<boolean> {
    const queued = await this.prisma.firebaseAccountDeletion.findUnique({
      where: { firebaseUid },
    });
    if (!queued) return true;

    try {
      await this.firebase.deleteUser(firebaseUid);
      await this.prisma.firebaseAccountDeletion.deleteMany({
        where: { firebaseUid },
      });
      return true;
    } catch (error) {
      const attempts = queued.attempts + 1;
      const backoffMs = Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS);
      const updated = await this.prisma.firebaseAccountDeletion.updateMany({
        where: { firebaseUid },
        data: {
          attempts: { increment: 1 },
          lastError: 'Firebase account deletion failed; retry scheduled.',
          nextAttemptAt: new Date(Date.now() + backoffMs),
        },
      });
      if (updated.count === 0) return true;
      this.logger.error(
        `Firebase account deletion remains queued for ${firebaseUid}.`,
        error instanceof Error ? error.stack : undefined,
      );
      return false;
    }
  }

  private async processPending(): Promise<void> {
    const pending = await this.prisma.firebaseAccountDeletion.findMany({
      where: { nextAttemptAt: { lte: new Date() } },
      orderBy: { createdAt: 'asc' },
      take: 25,
      select: { firebaseUid: true },
    });

    for (const item of pending) {
      try {
        await this.processUid(item.firebaseUid);
      } catch (error) {
        this.logger.error(
          `Failed to process Firebase deletion queue entry ${item.firebaseUid}.`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
  }
}
