import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { AuthService } from './auth.service';

type AppleJwk = crypto.JsonWebKey & { kid?: string; alg?: string };

interface AppleTokenClaims {
  iss: string;
  aud: string;
  exp: number;
  sub: string;
  email?: string;
  email_verified?: boolean | string;
}

const APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys';
const DEFAULT_APPLE_AUDIENCES = ['com.truefundi.app'];
const JWKS_TTL_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class AppleAuthService {
  private cachedKeys: AppleJwk[] = [];
  private cachedAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async login(idToken: string, deviceId?: string) {
    const claims = await this.verifyAppleIdentityToken(idToken);
    const user = await this.prisma.user.findUnique({
      where: { appleSubject: claims.sub },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException(
        'No TapFundi account is linked to this Apple ID. Register first.',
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
    const claims = await this.verifyAppleIdentityToken(input.idToken);
    const existing = await this.prisma.user.findUnique({
      where: { appleSubject: claims.sub },
      select: { id: true },
    });
    if (existing) {
      return this.auth.issueUserSession(existing.id, deviceId);
    }

    const emailVerified =
      claims.email_verified === true || claims.email_verified === 'true';
    const email =
      emailVerified && claims.email ? claims.email.toLowerCase() : null;

    try {
      const user = await this.prisma.user.create({
        data: {
          appleSubject: claims.sub,
          email,
          fullName: input.fullName.trim(),
          phoneNumber: input.phoneNumber ?? null,
          role: UserRole.CUSTOMER,
        },
        select: { id: true },
      });
      return this.auth.issueUserSession(user.id, deviceId);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'An account with this phone number or email already exists.',
        );
      }
      throw error;
    }
  }

  private async verifyAppleIdentityToken(
    idToken: string,
  ): Promise<AppleTokenClaims> {
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new UnauthorizedException('Invalid Apple identity token.');
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    let header: { kid?: string; alg?: string };
    let claims: AppleTokenClaims;
    try {
      header = JSON.parse(
        Buffer.from(encodedHeader, 'base64url').toString('utf8'),
      );
      claims = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      );
    } catch {
      throw new UnauthorizedException('Malformed Apple identity token.');
    }

    if (!header.kid || header.alg !== 'RS256') {
      throw new UnauthorizedException('Unsupported Apple token algorithm.');
    }

    const key = await this.getAppleKey(header.kid);
    if (!key) {
      throw new UnauthorizedException('Unknown Apple signing key.');
    }

    const publicKey = crypto.createPublicKey({ key, format: 'jwk' });
    const verified = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
      publicKey,
      Buffer.from(encodedSignature, 'base64url'),
    );
    if (!verified) {
      throw new UnauthorizedException('Invalid Apple token signature.');
    }

    if (claims.iss !== 'https://appleid.apple.com') {
      throw new UnauthorizedException('Invalid Apple token issuer.');
    }

    const allowedAudiences = (process.env.APPLE_CLIENT_IDS ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const audiences = allowedAudiences.length
      ? allowedAudiences
      : DEFAULT_APPLE_AUDIENCES;
    if (!audiences.includes(claims.aud)) {
      throw new UnauthorizedException('Invalid Apple token audience.');
    }

    if (!claims.exp || claims.exp * 1000 <= Date.now()) {
      throw new UnauthorizedException('Apple identity token has expired.');
    }
    if (!claims.sub) {
      throw new UnauthorizedException('Apple identity token missing subject.');
    }

    return claims;
  }

  private async getAppleKey(kid: string): Promise<AppleJwk | undefined> {
    const fresh = Date.now() - this.cachedAt < JWKS_TTL_MS;
    if (fresh && this.cachedKeys.length) {
      const hit = this.cachedKeys.find((item) => item.kid === kid);
      if (hit) return hit;
    }

    const response = await fetch(APPLE_JWKS_URL);
    if (!response.ok) {
      throw new UnauthorizedException('Unable to reach Apple signing keys.');
    }
    const body = (await response.json()) as { keys?: AppleJwk[] };
    this.cachedKeys = Array.isArray(body.keys) ? body.keys : [];
    this.cachedAt = Date.now();
    return this.cachedKeys.find((item) => item.kid === kid);
  }
}
