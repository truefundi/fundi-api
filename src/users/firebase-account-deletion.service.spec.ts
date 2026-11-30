import { PrismaService } from '../database/prisma.service';
import { FirebaseIdentityService } from '../auth/firebase-identity.service';
import { FirebaseAccountDeletionService } from './firebase-account-deletion.service';

describe('FirebaseAccountDeletionService', () => {
  const createService = () => {
    const prisma = {
      firebaseAccountDeletion: {
        findUnique: jest.fn().mockResolvedValue({
          firebaseUid: 'firebase-user-1',
          attempts: 0,
        }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const firebase = {
      deleteUser: jest.fn().mockResolvedValue(undefined),
    };
    return {
      service: new FirebaseAccountDeletionService(
        prisma as unknown as PrismaService,
        firebase as unknown as FirebaseIdentityService,
      ),
      prisma,
      firebase,
    };
  };

  it('removes the retry record after deleting the Firebase identity', async () => {
    const { service, prisma, firebase } = createService();

    await expect(service.processUid('firebase-user-1')).resolves.toBe(true);
    expect(firebase.deleteUser).toHaveBeenCalledWith('firebase-user-1');
    expect(prisma.firebaseAccountDeletion.deleteMany).toHaveBeenCalledWith({
      where: { firebaseUid: 'firebase-user-1' },
    });
  });

  it('leaves a retry record with backoff when Firebase deletion fails', async () => {
    const { service, prisma, firebase } = createService();
    firebase.deleteUser.mockRejectedValue(new Error('Firebase unavailable'));

    await expect(service.processUid('firebase-user-1')).resolves.toBe(false);
    expect(prisma.firebaseAccountDeletion.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { firebaseUid: 'firebase-user-1' },
        data: expect.objectContaining({
          attempts: { increment: 1 },
          lastError: expect.any(String),
          nextAttemptAt: expect.any(Date),
        }),
      }),
    );
  });
});
