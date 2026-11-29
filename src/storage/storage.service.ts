import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import { promises as fs } from 'fs';
import * as path from 'path';

type StorageDriver = 'local' | 's3' | 'cloudinary';
type CloudinaryResourceType = 'image' | 'video' | 'raw';

interface CloudinaryTarget {
  publicId: string;
  resourceType: CloudinaryResourceType;
  format?: string;
}

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const VIDEO_AUDIO_EXTENSIONS = new Set([
  'mp4',
  'webm',
  'mov',
  'm4a',
  'mp3',
  'ogg',
  'wav',
  'aac',
]);

// Stores files in Cloudinary, an S3-compatible bucket, or local disk for development.
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly driver: StorageDriver;
  private readonly localRoot: string;
  private readonly bucket: string;
  private readonly cloudinaryCloudName: string;
  private client?: S3Client;
  private signer?: S3Client;

  constructor() {
    const environment = process.env.NODE_ENV || 'development';
    const rawDriver = process.env.STORAGE_DRIVER?.trim();

    if (
      environment !== 'development' &&
      rawDriver !== 's3' &&
      rawDriver !== 'cloudinary'
    ) {
      throw new Error(
        `STORAGE_DRIVER=cloudinary or STORAGE_DRIVER=s3 is required when NODE_ENV is "${environment}".`,
      );
    }

    this.driver =
      rawDriver === 'cloudinary'
        ? 'cloudinary'
        : rawDriver === 's3'
          ? 's3'
          : 'local';
    this.localRoot = path.resolve(
      process.env.STORAGE_LOCAL_DIR || './uploads',
    );
    this.bucket = process.env.S3_BUCKET ?? '';
    this.cloudinaryCloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim() ?? '';

    if (this.driver === 'cloudinary') {
      const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
      const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
      if (!this.cloudinaryCloudName || !apiKey || !apiSecret) {
        throw new Error(
          'STORAGE_DRIVER=cloudinary requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.',
        );
      }
      cloudinary.config({
        cloud_name: this.cloudinaryCloudName,
        api_key: apiKey,
        api_secret: apiSecret,
        secure: true,
        analytics: false,
      });
    } else if (this.driver === 's3') {
      const endpoint = process.env.S3_ENDPOINT;
      const accessKeyId = process.env.S3_ACCESS_KEY_ID;
      const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
      if (!this.bucket || !endpoint || !accessKeyId || !secretAccessKey) {
        throw new Error(
          'STORAGE_DRIVER=s3 requires S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.',
        );
      }
      const base: S3ClientConfig = {
        region: process.env.S3_REGION || 'us-east-1',
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
        // Third-party S3 servers do not always support the SDK's default checksums.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      };
      this.client = new S3Client({ ...base, endpoint });
      // Signed links embed the host, so they use the address clients can actually reach.
      this.signer = new S3Client({
        ...base,
        endpoint: process.env.S3_PUBLIC_ENDPOINT || endpoint,
      });
    }
  }

  // Checks the configured storage on startup and fails fast when credentials/bucket fail.
  async onModuleInit() {
    if (this.driver === 'cloudinary') {
      try {
        await cloudinary.api.ping();
        this.logger.log(
          `Using Cloudinary storage (cloud "${this.cloudinaryCloudName}")`,
        );
      } catch (error) {
        const detail =
          error instanceof Error
            ? error.message
            : ((error as { error?: { message?: string } })?.error?.message ??
              String(error));
        this.logger.error(`Cannot reach Cloudinary: ${detail}`);
        throw new Error(`Cloudinary startup verification failed: ${detail}`);
      }
      return;
    }

    if (this.driver === 's3') {
      try {
        await this.s3().send(new HeadBucketCommand({ Bucket: this.bucket }));
        this.logger.log(`Using S3 bucket "${this.bucket}"`);
      } catch (error) {
        this.logger.error(
          `Cannot reach S3 bucket "${this.bucket}": ${(error as Error).message}`,
        );
        throw new Error(
          `S3 startup verification failed for bucket "${this.bucket}": ${(error as Error).message}`,
        );
      }
      return;
    }

    await fs.mkdir(this.localRoot, { recursive: true });
    this.logger.log(`Using local file storage at ${this.localRoot}`);
  }

  // Uploads a buffer to Cloudinary and returns its public_id and secure_url.
  async uploadToCloudinary(
    key: string,
    body: Buffer,
  ): Promise<{ publicId: string; secureUrl: string }> {
    const target = this.resolveCloudinaryTarget(key);
    const result = await new Promise<UploadApiResponse>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          public_id: target.publicId,
          resource_type: target.resourceType,
          ...(target.format ? { format: target.format } : {}),
          overwrite: true,
          invalidate: true,
        },
        (error, uploadResult) => {
          if (error || !uploadResult) {
            reject(
              error instanceof Error
                ? error
                : new Error(error?.message || 'Cloudinary upload failed.'),
            );
            return;
          }
          resolve(uploadResult);
        },
      );
      stream.end(body);
    });

    return {
      publicId: result.public_id,
      secureUrl: result.secure_url,
    };
  }

  // Saves a file under the given key.
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    if (this.driver === 'cloudinary') {
      await this.uploadToCloudinary(key, body);
      return;
    }
    if (this.driver === 's3') {
      await this.s3().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
      return;
    }
    const target = this.localPath(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
  }

  // Reads a stored file fully into memory (uploads are capped at 5 MiB).
  async get(key: string): Promise<Buffer> {
    try {
      if (this.driver === 'cloudinary') {
        const url = await this.getDownloadUrl(key);
        if (!url) {
          throw new NotFoundException('Stored file not found.');
        }
        const response = await fetch(url);
        if (response.status === 404) {
          throw new NotFoundException('Stored file not found.');
        }
        if (!response.ok) {
          throw new Error(
            `Failed to fetch stored file from Cloudinary (${response.status}).`,
          );
        }
        return Buffer.from(await response.arrayBuffer());
      }
      if (this.driver === 's3') {
        const response = await this.s3().send(
          new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        );
        if (!response.Body) {
          throw new NotFoundException('Stored file not found.');
        }
        return Buffer.from(await response.Body.transformToByteArray());
      }
      return await fs.readFile(this.localPath(key));
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      if (this.isMissing(error)) {
        throw new NotFoundException('Stored file not found.');
      }
      throw error;
    }
  }

  // Removes a stored file; deleting a missing key is not an error.
  async delete(key: string): Promise<void> {
    if (this.driver === 'cloudinary') {
      const target = this.resolveCloudinaryTarget(key);
      await cloudinary.uploader.destroy(target.publicId, {
        resource_type: target.resourceType,
        invalidate: true,
      });
      return;
    }
    if (this.driver === 's3') {
      await this.s3().send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return;
    }
    await fs.rm(this.localPath(key), { force: true });
  }

  // Returns an HTTPS URL for displaying a file (Cloudinary secure_url or S3 signed URL); null for local disk.
  async getDownloadUrl(key: string, ttlSeconds = 600): Promise<string | null> {
    if (this.driver === 'cloudinary') {
      const target = this.resolveCloudinaryTarget(key);
      return cloudinary.url(target.publicId, {
        secure: true,
        resource_type: target.resourceType,
        ...(target.format ? { format: target.format } : {}),
      });
    }
    if (this.driver !== 's3' || !this.signer) return null;
    return getSignedUrl(
      this.signer,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSeconds },
    );
  }

  private resolveCloudinaryTarget(key: string): CloudinaryTarget {
    const normalized = key.replace(/^\/+/, '');
    if (
      !normalized ||
      normalized.split('/').some((part) => part === '..' || part === '.')
    ) {
      throw new Error('Invalid storage key.');
    }

    const ext = path.posix.extname(normalized).slice(1).toLowerCase();
    if (ext && IMAGE_EXTENSIONS.has(ext)) {
      return {
        publicId: normalized.slice(0, -(ext.length + 1)),
        resourceType: 'image',
        format: ext === 'jpeg' ? 'jpg' : ext,
      };
    }
    if (ext && VIDEO_AUDIO_EXTENSIONS.has(ext)) {
      return {
        publicId: normalized.slice(0, -(ext.length + 1)),
        resourceType: 'video',
        format: ext,
      };
    }
    return {
      publicId: normalized,
      resourceType: 'raw',
    };
  }

  private s3(): S3Client {
    if (!this.client) throw new Error('S3 storage is not configured.');
    return this.client;
  }

  // Resolves a key inside the local storage folder and blocks path traversal.
  private localPath(key: string): string {
    const full = path.resolve(this.localRoot, key);
    if (!full.startsWith(this.localRoot + path.sep)) {
      throw new Error('Invalid storage key.');
    }
    return full;
  }

  private isMissing(error: unknown): boolean {
    const e = error as {
      name?: string;
      code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    return (
      e?.name === 'NoSuchKey' ||
      e?.code === 'ENOENT' ||
      e?.$metadata?.httpStatusCode === 404
    );
  }
}
