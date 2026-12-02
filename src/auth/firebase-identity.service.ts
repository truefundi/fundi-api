import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { App } from 'firebase-admin/app';
import type { DecodedIdToken } from 'firebase-admin/auth';

const FIREBASE_APP_NAME = 'fundi-api-auth';
const INVALID_TOKEN_CODES = new Set([
  'auth/argument-error',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/user-disabled',
  'auth/user-not-found',
]);

@Injectable()
export class FirebaseIdentityService implements OnModuleInit {
  private readonly logger = new Logger(FirebaseIdentityService.name);
  private app: App | null = null;

  constructor(private readonly config: ConfigService) {}

  async onModuleInit() {
    const encodedCredentials = this.config.get<string>(
      'firebase.serviceAccountBase64',
    );
    if (!encodedCredentials) {
      this.logger.warn(
        'Firebase auth is disabled; set FIREBASE_SERVICE_ACCOUNT_BASE64 to enable Google sign-in.',
      );
      return;
    }

    const credentials = this.parseServiceAccount(encodedCredentials);
    const { cert, getApps, initializeApp } = await import('firebase-admin/app');
    this.app =
      getApps().find((app) => app.name === FIREBASE_APP_NAME) ??
      initializeApp({ credential: cert(credentials) }, FIREBASE_APP_NAME);
  }

  async verifyIdToken(idToken: string): Promise<DecodedIdToken> {
    if (!this.app) {
      throw new ServiceUnavailableException(
        'Google sign-in is not configured on the server.',
      );
    }

    try {
      const { getAuth } = await import('firebase-admin/auth');
      return await getAuth(this.app).verifyIdToken(idToken, true);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        typeof error.code === 'string' &&
        INVALID_TOKEN_CODES.has(error.code)
      ) {
        throw new UnauthorizedException(
          'The Firebase ID token is invalid or expired.',
        );
      }
      throw error;
    }
  }

  async deleteUser(uid: string): Promise<void> {
    if (!this.app) {
      throw new ServiceUnavailableException(
        'Firebase account cleanup is not configured on the server.',
      );
    }

    try {
      const { getAuth } = await import('firebase-admin/auth');
      await getAuth(this.app).deleteUser(uid);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'auth/user-not-found'
      ) {
        return;
      }
      throw error;
    }
  }

  private parseServiceAccount(encodedCredentials: string) {
    let value: unknown;
    try {
      value = JSON.parse(
        Buffer.from(encodedCredentials, 'base64').toString('utf8'),
      );
    } catch {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT_BASE64 must contain base64-encoded service-account JSON.',
      );
    }

    if (typeof value !== 'object' || value === null) {
      throw new Error(
        'Firebase service-account credentials must be a JSON object.',
      );
    }

    const credentials = value as Record<string, unknown>;
    const projectId = credentials.project_id;
    const clientEmail = credentials.client_email;
    const privateKey = credentials.private_key;
    if (
      typeof projectId !== 'string' ||
      typeof clientEmail !== 'string' ||
      typeof privateKey !== 'string'
    ) {
      throw new Error(
        'Firebase service-account JSON is missing project_id, client_email, or private_key.',
      );
    }

    return { projectId, clientEmail, privateKey };
  }
}
