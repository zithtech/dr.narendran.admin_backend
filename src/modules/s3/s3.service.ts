import path from 'node:path';
import type { Readable } from 'node:stream';

import { GetObjectCommand, PutObjectCommand, S3 } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { env } from '@/config/env.js';
import { ServiceUnavailableError } from '@/http/errors.js';
import { logger } from '@/lib/logger.js';

/**
 * Object storage (Cloudflare R2 / AWS S3) - the ONLY place uploaded files live.
 *
 * Nothing is written to or read from the container disk: a local copy would be
 * lost on every redeploy, differ between instances, and (via the old /uploads
 * static mount) was served without authentication. A failed upload throws
 * ServiceUnavailableError (503) instead of reporting success with a local URL.
 */

function getContentTypeFromKey(key: string): string {
  const ext = path.extname(key).toLowerCase();
  switch (ext) {
    case '.pdf':
      return 'application/pdf';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.doc':
      return 'application/msword';
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.txt':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

export class S3Service {
  private s3: S3;
  private bucketName: string;
  private isR2: boolean;

  constructor() {
    // Cloudflare R2 is preferred if configured
    if (env.R2_ACCOUNT_ID || env.R2_ACCESS_KEY_ID || env.R2_ENDPOINT) {
      this.isR2 = true;
      this.bucketName = env.R2_BUCKET_NAME || env.S3_BUCKET_NAME;
      const endpoint =
        env.R2_ENDPOINT ||
        (env.R2_ACCOUNT_ID
          ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
          : undefined);
      const r2Config: ConstructorParameters<typeof S3>[0] = {
        region: 'auto',
        credentials: {
          accessKeyId: env.R2_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID || '',
          secretAccessKey:
            env.R2_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY || '',
        },
      };
      if (endpoint) {
        r2Config.endpoint = endpoint;
      }
      this.s3 = new S3(r2Config);
    } else {
      this.isR2 = false;
      this.bucketName = env.S3_BUCKET_NAME;
      this.s3 = new S3({
        region: env.AWS_REGION || 'ap-south-2',
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID || '',
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY || '',
        },
      });
    }
  }

  getBucketName(): string {
    return this.bucketName;
  }

  private objectUrl(key: string): string {
    if (this.isR2 && env.R2_PUBLIC_URL) {
      return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
    }
    const region = env.AWS_REGION || 'ap-south-2';
    if (this.isR2) {
      return `https://${this.bucketName}.r2.cloudflarestorage.com/${key}`;
    }
    if (this.bucketName.includes('.')) {
      // Dotted bucket names break the virtual-hosted TLS wildcard cert: use path-style.
      return `https://s3.${region}.amazonaws.com/${this.bucketName}/${key}`;
    }
    return `https://${this.bucketName}.s3.${region}.amazonaws.com/${key}`;
  }

  /**
   * Upload a Buffer to Cloudflare R2 / AWS S3.
   * Throws ServiceUnavailableError when the object could not be stored.
   */
  async uploadBuffer(
    key: string,
    buffer: Buffer,
    contentType = 'application/pdf',
  ): Promise<{ fileUrl: string; key: string }> {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: key,
          Body: buffer,
          ContentType: contentType,
        }),
      );
    } catch (err) {
      logger.error({ err, key }, 'Object storage upload failed');
      throw new ServiceUnavailableError('Could not upload the file to storage. Please try again.');
    }
    return { fileUrl: this.objectUrl(key), key };
  }

  async getUploadUrl(
    key: string,
    contentType: string,
    expiresIn = 60,
  ): Promise<{ uploadUrl: string; fileUrl: string; key: string }> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        ContentType: contentType,
      });
      const uploadUrl = await getSignedUrl(this.s3, command, { expiresIn });
      return { uploadUrl, fileUrl: this.objectUrl(key), key };
    } catch (err) {
      logger.error({ err, key }, 'Could not create a presigned upload URL');
      throw new ServiceUnavailableError('Could not prepare the upload. Please try again.');
    }
  }

  /**
   * Generate a pre-signed URL for reading a file (GET). If signing fails, returns the
   * authenticated proxy route, which streams from object storage (never local disk).
   */
  async getReadUrl(rawKey: string, expiresIn = 3600): Promise<string> {
    let key = rawKey.replace(/^\/+/, '');
    if (this.bucketName && key.startsWith(`${this.bucketName}/`)) {
      key = key.slice(this.bucketName.length + 1);
    }

    if (this.isR2 && env.R2_PUBLIC_URL) {
      return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
    }

    try {
      const command = new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      return await getSignedUrl(this.s3, command, { expiresIn });
    } catch {
      return `/api/proxy/image?key=${encodeURIComponent(key)}`;
    }
  }

  /**
   * Stream an object from Cloudflare R2 / AWS S3.
   */
  async getObjectStream(
    key: string,
  ): Promise<{ stream: Readable; contentType: string }> {
    const response = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
    );
    return {
      stream: response.Body as Readable,
      contentType: response.ContentType ?? getContentTypeFromKey(key),
    };
  }

  /**
   * Delete an object from Cloudflare R2 / AWS S3. Best-effort: callers use it for
   * cleanup after the database change, so a failure is logged, not thrown.
   */
  async deleteFile(key: string): Promise<void> {
    try {
      await this.s3.deleteObject({
        Bucket: this.bucketName,
        Key: key,
      });
    } catch (err) {
      logger.warn({ err, key }, 'Object storage delete failed');
    }
  }
}

export const s3Service = new S3Service();
