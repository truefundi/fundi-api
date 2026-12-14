import { PrismaService } from '../database/prisma.service';
import { AuthService } from './auth.service';
import { FirebaseIdentityService } from './firebase-identity.service';
import { GoogleAuthService } from './google-auth.service';

describe('GoogleAuthService', () => {
  const identity = {
    uid: 'firebase-user-1',
    email: 'google@example.com',
    email_verified: true,
  };

  const createService = () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      firebaseAccountDeletion: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    const firebase = {
      verifyIdToken: jest.fn().mockResolvedValue(identity),
      deleteUser: jest.fn().mockResolvedValue(undefined),
    };
    const auth = {
      issueUserSession: jest
        .fn()
        .mockResolvedValue({ accessToken: 'api-token' }),
      registerGoogleUser: jest
        .fn()
        .mockResolvedValue({ accessToken: 'api-token' }),
    };
    const service = new GoogleAuthService(
      prisma as unknown as PrismaService,
      firebase as unknown as FirebaseIdentityService,
      auth as unknown as AuthService,
    );
    return { service, prisma, firebase, auth };
  };

  it('creates a linked Fundi account and returns API tokens', async () => {
    const { service, auth, firebase } = createService();
    const input = {
      idToken: 'firebase-id-token',
      fullName: 'Google User',
      phoneNumber: '+250788123456',
    };

    await expect(service.register(input, 'device-1')).resolves.toEqual({
      accessToken: 'api-token',
    });
    expect(auth.registerGoogleUser).toHaveBeenCalledWith(
      {
        firebaseUid: identity.uid,
        email: identity.email,
        fullName: input.fullName,
        phoneNumber: input.phoneNumber,
      },
      'device-1',
    );
    expect(firebase.deleteUser).not.toHaveBeenCalled();
  });

  it('registers a Google account without a phone number', async () => {
    const { service, auth, firebase } = createService();

    await expect(
      service.register({
        idToken: 'firebase-id-token',
        fullName: 'Google User',
      }),
    ).resolves.toEqual({ accessToken: 'api-token' });
    expect(auth.registerGoogleUser).toHaveBeenCalledWith(
      {
        firebaseUid: identity.uid,
        email: identity.email,
        fullName: 'Google User',
        phoneNumber: null,
      },
      undefined,
    );
    expect(firebase.deleteUser).not.toHaveBeenCalled();
  });

  it('deletes the Firebase identity when database registration fails', async () => {
    const { service, firebase, auth } = createService();
    const failure = new Error('database unavailable');
    auth.registerGoogleUser.mockRejectedValue(failure);

    await expect(
      service.register(
        {
          idToken: 'firebase-id-token',
          fullName: 'Google User',
          phoneNumber: '+250788123456',
        },
        'device-1',
      ),
    ).rejects.toBe(failure);
    expect(firebase.deleteUser).toHaveBeenCalledWith(identity.uid);
  });

  it('queues Firebase cleanup if compensating deletion also fails', async () => {
    const { service, prisma, firebase, auth } = createService();
    auth.registerGoogleUser.mockRejectedValue(
      new Error('database unavailable'),
    );
    firebase.deleteUser.mockRejectedValue(new Error('Firebase unavailable'));

    await expect(
      service.register({
        idToken: 'firebase-id-token',
        fullName: 'Google User',
        phoneNumber: '+250788123456',
      }),
    ).rejects.toThrow('database unavailable');
    expect(prisma.firebaseAccountDeletion.upsert).toHaveBeenCalledWith({
      where: { firebaseUid: identity.uid },
      create: { firebaseUid: identity.uid },
      update: { nextAttemptAt: expect.any(Date), lastError: null },
    });
  });

  it('does not silently create an account during Google login', async () => {
    const { service, auth } = createService();

    await expect(service.login('firebase-id-token')).rejects.toThrow(
      'If you already have a Fundi account, sign in to it and link Google from your profile.',
    );
    expect(auth.issueUserSession).not.toHaveBeenCalled();
  });

  it('issues a Fundi session for an account linked by Firebase UID', async () => {
    const { service, prisma, auth } = createService();
    prisma.user.findUnique.mockResolvedValue({ id: 'fundi-user-1' });

    await expect(
      service.login('firebase-id-token', 'device-1'),
    ).resolves.toEqual({
      accessToken: 'api-token',
    });
    expect(auth.issueUserSession).toHaveBeenCalledWith(
      'fundi-user-1',
      'device-1',
    );
  });

  it('cleans up a new Firebase identity when phone or email is already used', async () => {
    const { service, firebase, auth } = createService();
    auth.registerGoogleUser.mockRejectedValue({ code: 'P2002' });

    await expect(
      service.register({
        idToken: 'firebase-id-token',
        fullName: 'Google User',
        phoneNumber: '+250788123456',
      }),
    ).rejects.toThrow(
      'Sign in to the existing account and link Google from your profile.',
    );
    expect(firebase.deleteUser).toHaveBeenCalledWith(identity.uid);
  });
});
