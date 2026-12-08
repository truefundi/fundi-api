import {
  DEV_ACCESS_SECRET_FALLBACK,
  DEV_REFRESH_SECRET_FALLBACK,
  DEV_TOKEN_HASH_SECRET_FALLBACK,
  isKnownDevFallbackSecret,
} from '../common/crypto/jwt-secrets';

const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/;

// Loads typed runtime settings from the process environment and fails fast outside development.
export default () => {
  const environment = process.env.NODE_ENV || 'development';

  // Anything outside local development ('production', 'staging', etc.) must never
  // boot with missing secrets, local disk storage, or published fallback keys.
  if (environment !== 'development') {
    const driver = process.env.STORAGE_DRIVER?.trim();
    const storageRequired =
      driver === 'cloudinary'
        ? [
            'CLOUDINARY_CLOUD_NAME',
            'CLOUDINARY_API_KEY',
            'CLOUDINARY_API_SECRET',
          ]
        : driver === 's3'
          ? [
              'S3_BUCKET',
              'S3_ENDPOINT',
              'S3_ACCESS_KEY_ID',
              'S3_SECRET_ACCESS_KEY',
            ]
          : [];

    const required = [
      'DATABASE_URL',
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'TOKEN_HASH_SECRET',
      'ADMIN_TOTP_ENCRYPTION_KEY',
      'NATIONAL_ID_ENCRYPTION_KEY',
      'WEBAUTHN_RP_ID',
      'WEBAUTHN_ORIGIN',
      'STORAGE_DRIVER',
      ...storageRequired,
    ].filter((key) => !process.env[key]?.trim());

    if (required.length > 0) {
      throw new Error(
        `Missing required production secrets: ${required.join(', ')}`,
      );
    }

    if (driver !== 's3' && driver !== 'cloudinary') {
      throw new Error(
        `STORAGE_DRIVER must be "cloudinary" or "s3" when NODE_ENV is "${environment}".`,
      );
    }

    const secretKeysToCheck = [
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'TOKEN_HASH_SECRET',
      'MOCK_PAYMENT_KEY',
      'MOCK_PAYMENT_SECRET',
    ] as const;
    const fallbackUsed = secretKeysToCheck.filter((key) =>
      isKnownDevFallbackSecret(process.env[key]),
    );
    if (fallbackUsed.length > 0) {
      throw new Error(
        `Refusing known development fallback secrets in ${environment}: ${fallbackUsed.join(', ')}`,
      );
    }

    if (process.env.JWT_ACCESS_SECRET === process.env.JWT_REFRESH_SECRET) {
      throw new Error(
        'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different in production.',
      );
    }

    if (!HEX_64_PATTERN.test(process.env.ADMIN_TOTP_ENCRYPTION_KEY!)) {
      throw new Error(
        'ADMIN_TOTP_ENCRYPTION_KEY must be 64 hexadecimal characters.',
      );
    }
    if (!HEX_64_PATTERN.test(process.env.NATIONAL_ID_ENCRYPTION_KEY!)) {
      throw new Error(
        'NATIONAL_ID_ENCRYPTION_KEY must be 64 hexadecimal characters.',
      );
    }
  }

  const isDev = environment === 'development';

  return {
    environment,
    port: parseInt(process.env.PORT || '3000', 10),
    database: {
      url: process.env.DATABASE_URL,
    },
    redis: {
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      url: process.env.REDIS_URL || undefined,
      password: process.env.REDIS_PASSWORD || undefined,
      username: process.env.REDIS_USERNAME || undefined,
      db:
        process.env.REDIS_DB !== undefined && process.env.REDIS_DB !== ''
          ? parseInt(process.env.REDIS_DB, 10)
          : undefined,
      tls: process.env.REDIS_TLS === 'true',
    },
    sms: {
      mode:
        process.env.SMS_MODE || (isDev ? 'console' : 'provider'),
    },
    email: {
      smtpHost: process.env.SMTP_HOST,
      smtpPort: Number(process.env.SMTP_PORT) || 587,
      smtpSecure: process.env.SMTP_SECURE === 'true',
      smtpUser: process.env.SMTP_USER,
      smtpPassword: process.env.SMTP_PASSWORD,
      from: process.env.EMAIL_FROM,
    },
    google: {
      webClientId: process.env.GOOGLE_WEB_CLIENT_ID,
    },
    otp: {
      ttlSeconds: Number(process.env.OTP_TTL_SECONDS) || 300,
    },
    auth: {
      passwordBcryptRounds:
        Number(process.env.AUTH_PASSWORD_BCRYPT_ROUNDS) || 12,
      passwordMaxAttempts: Number(process.env.AUTH_PASSWORD_MAX_ATTEMPTS) || 5,
      passwordLockoutSeconds:
        Number(process.env.AUTH_PASSWORD_LOCKOUT_SECONDS) || 900,
      passkeyChallengeTtlSeconds:
        Number(process.env.PASSKEY_CHALLENGE_TTL_SECONDS) || 300,
    },
    firebase: {
      serviceAccountBase64: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64,
    },
    webauthn: {
      rpId: process.env.WEBAUTHN_RP_ID || undefined,
      rpName: process.env.WEBAUTHN_RP_NAME || 'Fundi',
      origins: (process.env.WEBAUTHN_ORIGIN || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    },
    jwt: {
      accessSecret:
        process.env.JWT_ACCESS_SECRET ||
        (isDev ? DEV_ACCESS_SECRET_FALLBACK : undefined),
      refreshSecret:
        process.env.JWT_REFRESH_SECRET ||
        (isDev ? DEV_REFRESH_SECRET_FALLBACK : undefined),
      tokenHashSecret:
        process.env.TOKEN_HASH_SECRET ||
        (isDev
          ? process.env.JWT_REFRESH_SECRET || DEV_TOKEN_HASH_SECRET_FALLBACK
          : undefined),
      accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN || '7d',
      refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d',
    },
    adminAuth: {
      bcryptRounds: Number(process.env.ADMIN_BCRYPT_ROUNDS) || 12,
      maxLoginAttempts: Number(process.env.ADMIN_MAX_LOGIN_ATTEMPTS) || 5,
      loginLockoutSeconds:
        Number(process.env.ADMIN_LOGIN_LOCKOUT_SECONDS) || 900,
      twoFactorPendingSeconds:
        Number(process.env.ADMIN_2FA_PENDING_SECONDS) || 300,
      twoFactorMaxTries: Number(process.env.ADMIN_2FA_MAX_TRIES) || 5,
      twoFactorAttemptWindowSeconds:
        Number(process.env.ADMIN_2FA_ATTEMPT_WINDOW_SECONDS) || 900,
      // Label the authenticator app shows, and the issuer in the otpauth:// URI. It has
      // to match in both the label and the query parameter or the scan is rejected.
      totpIssuer: process.env.ADMIN_TOTP_ISSUER || 'Fundi',
      totpWindow: Number(process.env.ADMIN_TOTP_WINDOW) || 1,
      accessExpiresIn: process.env.ADMIN_ACCESS_EXPIRES_IN || '1d',
      refreshExpiresIn: process.env.ADMIN_REFRESH_EXPIRES_IN || '5d',
      devOtpEnabled:
        process.env.ADMIN_DEV_OTP_ENABLED !== undefined
          ? process.env.ADMIN_DEV_OTP_ENABLED === 'true'
          : environment !== 'production',
      cookie: {
        sameSite: process.env.ADMIN_COOKIE_SAME_SITE || 'lax',
        secure: process.env.ADMIN_COOKIE_SECURE
          ? process.env.ADMIN_COOKIE_SECURE === 'true'
          : environment === 'production',
        domain: process.env.ADMIN_COOKIE_DOMAIN || undefined,
      },
    },
    security: {
      totpEncryptionKey: process.env.ADMIN_TOTP_ENCRYPTION_KEY,
      nationalIdEncryptionKey: process.env.NATIONAL_ID_ENCRYPTION_KEY,
    },
    mockPayment: {
      key: process.env.MOCK_PAYMENT_KEY,
      secret: process.env.MOCK_PAYMENT_SECRET,
    },
    storage: {
      driver: process.env.STORAGE_DRIVER || 'local',
      cloudinary: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        apiKey: process.env.CLOUDINARY_API_KEY,
        apiSecret: process.env.CLOUDINARY_API_SECRET,
      },
    },
    geocoding: {
      endpoint:
        process.env.GEOCODING_ENDPOINT ||
        'https://nominatim.openstreetmap.org/search',
      suggestionsEndpoint:
        process.env.GEOCODING_SUGGESTIONS_ENDPOINT ||
        'https://photon.komoot.io/api/',
      userAgent: process.env.GEOCODING_USER_AGENT || 'FundiBackend/0.1.0',
    },
    cors: {
      origins: (
        process.env.CORS_ORIGINS ||
        'http://localhost:3000,http://localhost:8081'
      )
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    },
  };
};
