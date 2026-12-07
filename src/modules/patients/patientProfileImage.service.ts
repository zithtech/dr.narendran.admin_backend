import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { pool } from '@/db/pool.js';
import { ServiceUnavailableError, ValidationError } from '@/http/errors.js';
import { logger } from '@/lib/logger.js';
import { s3Service } from '@/modules/s3/s3.service.js';

/**
 * Patient profile image storage.
 *
 * Every patient profile photo (admin Create/Edit Patient, and the patient's own
 * avatar upload) goes through here, and from here through the existing
 * `s3Service.uploadBuffer` - which is used as-is.
 *
 * `uploadBuffer` always persists a local copy under `uploads/` before the cloud
 * PUT, and when the PUT fails it returns a `/api/proxy/image?key=` URL that only
 * resolves on the server that happens to hold that local copy. For profile
 * photos neither is wanted, so this module:
 *   - removes the local copy once `uploadBuffer` returns, and
 *   - treats a non-absolute `fileUrl` as a failed cloud upload and rejects it,
 *     so no server-local reference is ever stored on a patient record.
 */

export const PATIENT_PROFILE_IMAGE_PREFIX = 'uploads/patient-profiles/';
export const PATIENT_PROFILE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

interface ImageType { mime: string; ext: string }

const JPEG: ImageType = { mime: 'image/jpeg', ext: 'jpg' };
const PNG: ImageType = { mime: 'image/png', ext: 'png' };
const WEBP: ImageType = { mime: 'image/webp', ext: 'webp' };
const GIF: ImageType = { mime: 'image/gif', ext: 'gif' };

export const PATIENT_PROFILE_IMAGE_MIME_TYPES = [JPEG.mime, PNG.mime, WEBP.mime, GIF.mime];

/** Identify the image type from the file's leading bytes rather than trusting the client's MIME header. */
export function detectImageType(buffer: Buffer): ImageType | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return JPEG;
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return PNG;
  }
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return GIF;
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return WEBP;
  }
  return null;
}

/** Validates size, declared MIME type and actual content. Returns the detected type. */
export function validatePatientProfileImage(buffer: Buffer, declaredMime?: string | null): ImageType {
  if (!buffer || buffer.length === 0) {
    throw new ValidationError('No image file provided for upload.');
  }
  if (buffer.length > PATIENT_PROFILE_IMAGE_MAX_BYTES) {
    throw new ValidationError('Image file size exceeds the 10MB limit.');
  }
  const mime = (declaredMime ?? '').toLowerCase();
  if (mime && !PATIENT_PROFILE_IMAGE_MIME_TYPES.includes(mime)) {
    throw new ValidationError(
      `Unsupported image format (${declaredMime}). Allowed formats: JPG, PNG, WEBP, GIF.`,
    );
  }
  const detected = detectImageType(buffer);
  if (!detected) {
    throw new ValidationError('The uploaded file is not a valid JPG, PNG, WEBP or GIF image.');
  }
  return detected;
}

function buildKey(type: ImageType, originalName?: string | null, subfolder?: string | null): string {
  const base =
    path
      .basename(originalName || 'profile', path.extname(originalName || ''))
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 60) || 'profile';
  const folder = subfolder ? `${subfolder.replace(/[^a-zA-Z0-9_-]/g, '_')}/` : '';
  return `${PATIENT_PROFILE_IMAGE_PREFIX}${folder}${Date.now()}_${randomUUID().slice(0, 8)}_${base}.${type.ext}`;
}

/** Remove the local safety copy `uploadBuffer` writes, without touching the cloud object. */
async function removeLocalCopy(key: string): Promise<void> {
  try {
    const localPath = s3Service.getLocalFilePath(key);
    // Keys are unique (timestamp + random), so only ever remove the file this upload created.
    if (path.basename(localPath) !== path.basename(key)) return;
    await fs.promises.unlink(localPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn({ err, key }, 'Could not remove local copy of patient profile image');
    }
  }
}

export interface UploadedProfileImage {
  /** The S3 object URL, as returned by the existing S3 service. This is what gets stored. */
  url: string;
  key: string;
  mimeType: string;
  size: number;
}

/**
 * Upload a patient profile image to S3 via the existing S3 service.
 * Throws instead of returning a reference that only exists on this server's disk.
 */
export async function uploadPatientProfileImage(params: {
  buffer: Buffer;
  mimeType?: string | null;
  originalName?: string | null;
  subfolder?: string | null;
}): Promise<UploadedProfileImage> {
  const type = validatePatientProfileImage(params.buffer, params.mimeType);
  const key = buildKey(type, params.originalName, params.subfolder);

  const result = await s3Service.uploadBuffer(key, params.buffer, type.mime);
  await removeLocalCopy(result.key || key);

  if (!/^https?:\/\//i.test(result.fileUrl)) {
    // uploadBuffer swallowed a cloud failure and fell back to local disk.
    throw new ServiceUnavailableError(
      'Could not upload the profile image to storage. Please try again.',
    );
  }

  return { url: result.fileUrl, key: result.key || key, mimeType: type.mime, size: params.buffer.length };
}

/** Best-effort removal of an uploaded profile image (e.g. when the DB write that should reference it fails). */
export async function deletePatientProfileImage(key: string): Promise<void> {
  try {
    await s3Service.deleteFile(key);
  } catch (err) {
    logger.warn({ err, key }, 'Failed to delete patient profile image');
  }
}

export function isPatientProfileImageKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.startsWith(PATIENT_PROFILE_IMAGE_PREFIX) &&
    !key.includes('..') &&
    /^[a-zA-Z0-9_./-]+$/.test(key)
  );
}

/**
 * Delete a profile image that was uploaded but never saved to a patient
 * (e.g. the Create/Edit form was closed, or the save failed and was abandoned).
 * Refuses anything outside the patient-profile prefix, and anything still
 * referenced by a patient record, so it can never remove a photo in use.
 */
export async function discardUnreferencedProfileImage(key: unknown): Promise<{ deleted: boolean }> {
  if (!isPatientProfileImageKey(key)) {
    throw new ValidationError('Invalid profile image key.');
  }
  const { rowCount } = await pool.query(
    `SELECT 1 FROM patients WHERE profile_image_url IS NOT NULL AND position($1 in profile_image_url) > 0 LIMIT 1`,
    [key],
  );
  if (rowCount && rowCount > 0) {
    return { deleted: false };
  }
  await deletePatientProfileImage(key);
  return { deleted: true };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Normalise a profile image reference before it is written to the database.
 *
 * Read APIs hand out presigned (24h) S3 URLs or backend proxy URLs. When an
 * edit form posts one of those back unchanged, storing it verbatim would save
 * a link that expires. This reduces such values to the canonical stored form
 * (the unsigned S3 URL or the storage key) that `signProfileUrl` re-signs on read.
 */
export function normalizeProfileImageReference(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  let v = value.trim();
  if (!v || v === 'null' || v === 'undefined') return null;

  // Unwrap backend proxy URLs (relative or absolute).
  const proxy = /^(?:https?:\/\/[^/]+)?\/api\/(?:proxy\/image|patients\/proxy-image)\?(key|url)=([^&]+)/i.exec(v);
  if (proxy?.[2]) {
    v = safeDecode(proxy[2]).trim();
    if (!v) return null;
  }

  // Strip presigned query strings from S3 / R2 object URLs.
  if (
    /^https?:\/\//i.test(v) &&
    (v.includes('amazonaws.com/') || v.includes('r2.cloudflarestorage.com/')) &&
    /[?&]X-Amz-/i.test(v)
  ) {
    v = v.split('?')[0] ?? v;
  }

  return v;
}
