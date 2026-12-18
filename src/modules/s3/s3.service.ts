import type {Readable} from 'node:stream';

import {GetObjectCommand, PutObjectCommand, S3} from '@aws-sdk/client-s3';
import {getSignedUrl} from '@aws-sdk/s3-request-presigner';

import {env} from '@/config/env.js';
import {ServiceUnavailableError} from '@/http/errors.js';
import {logger} from '@/lib/logger.js';
import {mimeTypeFromFileName} from '@/modules/chat/fileValidation.js';
import {READ_URL_TTL_SECONDS} from '@/modules/s3/fileAccess.js';

const STORAGE_UNAVAILABLE =
  'The file could not be saved to storage. Please try again.';

function getContentTypeFromKey(key: string): string {
  return mimeTypeFromFileName(key) ?? 'application/octet-stream';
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

  /**
   * True only for an https URL that addresses an object in OUR bucket, by exact
   * host (and bucket path for path-style URLs). Used before the server fetches a
   * URL it was handed, so it can never be pointed at another host (SSRF): a
   * substring or suffix match such as "*.amazonaws.com" would let any bucket,
   * EC2 host or lookalike through.
   */
  isOwnBucketUrl(rawUrl: string): boolean {
    const bucket = this.bucketName.toLowerCase();
    if (!bucket) return false;

    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port)
      return false;

    const host = url.hostname.toLowerCase();
    const inBucketPath =
      url.pathname.startsWith(`/${bucket}/`) &&
      url.pathname.length > bucket.length + 2;
    const hasKey = url.pathname.length > 1;

    if (this.isR2) {
      const endpointHost = (() => {
        const raw =
          env.R2_ENDPOINT ||
          (env.R2_ACCOUNT_ID
            ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
            : '');
        try {
          return raw ? new URL(raw).hostname.toLowerCase() : '';
        } catch {
          return '';
        }
      })();
      if (!endpointHost) return false;
      return (
        (host === endpointHost && inBucketPath) ||
        (host === `${bucket}.${endpointHost}` && hasKey)
      );
    }

    const region = (env.AWS_REGION || 'ap-south-2').toLowerCase();
    const virtualHosts = [
      `${bucket}.s3.${region}.amazonaws.com`,
      `${bucket}.s3-${region}.amazonaws.com`,
      `${bucket}.s3.amazonaws.com`,
    ];
    const pathHosts = [
      `s3.${region}.amazonaws.com`,
      `s3-${region}.amazonaws.com`,
      's3.amazonaws.com',
    ];
    return (
      (virtualHosts.includes(host) && hasKey) ||
      (pathHosts.includes(host) && inBucketPath)
    );
  }

  /**
   * Upload a Buffer to Cloudflare R2 / AWS S3. Throws when the upload fails: a
   * record must never point at a file that was not stored.
   */
  async uploadBuffer(
    key: string,
    buffer: Buffer,
    contentType = 'application/pdf',
  ): Promise<{fileUrl: string; key: string}> {
    try {
      const command = new PutObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      });
      await this.s3.send(command);

      const region = env.AWS_REGION || 'ap-south-2';
      let fileUrl: string;
      if (this.isR2) {
        fileUrl = `https://${this.bucketName}.r2.cloudflarestorage.com/${key}`;
      } else if (this.bucketName.includes('.')) {
        // When bucket name contains dots, virtual-hosted style fails TLS wildcard cert (*.s3.region.amazonaws.com).
        // Use standard AWS path-style URL.
        fileUrl = `https://s3.${region}.amazonaws.com/${this.bucketName}/${key}`;
      } else {
        fileUrl = `https://${this.bucketName}.s3.${region}.amazonaws.com/${key}`;
      }

      return {fileUrl, key};
    } catch (err) {
      logger.error({err, key}, 'Object storage upload failed');
      throw new ServiceUnavailableError(STORAGE_UNAVAILABLE, {cause: err});
    }
  }

  async getUploadUrl(
    key: string,
    contentType: string,
    expiresIn = 60,
  ): Promise<{uploadUrl: string; fileUrl: string; key: string}> {
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      ContentType: contentType,
    });

    const uploadUrl = await getSignedUrl(this.s3, command, {expiresIn});
    const region = env.AWS_REGION || 'ap-south-2';
    let fileUrl: string;
    if (this.isR2) {
      fileUrl = `https://${this.bucketName}.r2.cloudflarestorage.com/${key}`;
    } else if (this.bucketName.includes('.')) {
      fileUrl = `https://s3.${region}.amazonaws.com/${this.bucketName}/${key}`;
    } else {
      fileUrl = `https://${this.bucketName}.s3.${region}.amazonaws.com/${key}`;
    }

    return {uploadUrl, fileUrl, key};
  }

  /**
   * Generate a pre-signed URL for reading a file (GET).
   *
   * It never lasts longer than READ_URL_TTL_SECONDS, whatever the caller asks
   * for, so do not save it or email it: save the key or the plain `fileUrl` and
   * sign on read. R2_PUBLIC_URL is not used here: those links never expire.
   */
  async getReadUrl(
    rawKey: string,
    expiresIn = READ_URL_TTL_SECONDS,
  ): Promise<string> {
    let key = rawKey.replace(/^\/+/, '');
    if (this.bucketName && key.startsWith(`${this.bucketName}/`)) {
      key = key.slice(this.bucketName.length + 1);
    }

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      ResponseCacheControl: 'private, no-store',
      // A type we do not accept (e.g. an old SVG) must download, not open as a page.
      ...(mimeTypeFromFileName(key)
        ? {}
        : {ResponseContentDisposition: 'attachment'}),
    });
    return getSignedUrl(this.s3, command, {
      expiresIn: Math.min(expiresIn, READ_URL_TTL_SECONDS),
    });
  }

  /**
   * Stream object from Cloudflare R2 / AWS S3
   */
  async getObjectStream(
    key: string,
  ): Promise<{stream: Readable; contentType: string}> {
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
    });
    const response = await this.s3.send(command);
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
      logger.warn({err, key}, 'Object storage delete failed');
    }
  }
}

export const s3Service = new S3Service();
