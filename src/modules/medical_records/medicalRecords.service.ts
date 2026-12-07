import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { env } from '@/config/env.js';
import { logger } from '@/lib/logger.js';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '@/http/errors.js';
import { notifyLabReportUpdated } from '@/modules/notifications/labReportNotifications.js';
import { s3Service } from '@/modules/s3/s3.service.js';
import { medicalRecordsRepository } from './medicalRecords.repository.js';
import type {
  ListMedicalRecordsQuery,
  UpdateMedicalRecordBody,
} from './medicalRecords.schema.js';
import type {
  MedicalRecord,
  MedicalRecordsListResponse,
  PatientDossier,
  UploadMedicalRecordInput,
} from './medicalRecords.types.js';

const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
];

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25MB limit

/** Every medical-record document lives under this S3 prefix. */
const STORAGE_KEY_PATTERN = /^lab_reports\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export const REQUIRES_MIGRATION_MESSAGE =
  'This document is not stored in S3 and requires migration to S3 before it can be opened.';

/**
 * Upload filenames reach the API as UTF-8 bytes that were read as Latin-1, so
 * a narrow no-break space (bytes E2 80 AF) in a macOS screenshot name shows as "\u00e2\u0080\u00af". Undo that
 * when, and only when, the name is valid UTF-8 read as Latin-1. Display only:
 * stored data is not changed.
 */
export function repairFileName(name: string): string {
  const codes = [...(name || '')].map((ch) => ch.codePointAt(0) ?? 0);
  if (!codes.some((c) => c >= 0x80) || codes.some((c) => c > 0xff)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

/** A storage key we are willing to read: under lab_reports/, no traversal, no URL. */
export function validStorageKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let key: string;
  try {
    key = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (key.length > 512 || key.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return STORAGE_KEY_PATTERN.test(key) ? key : null;
}

/** The key of an object in the configured bucket, or null for any other URL. */
export function keyFromBucketUrl(url: string | null | undefined): string | null {
  if (!url || !/^https:\/\//i.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const publicBase = env.R2_PUBLIC_URL?.replace(/\/+$/, '');
  if (publicBase && url.startsWith(`${publicBase}/`)) {
    return validStorageKey(url.slice(publicBase.length + 1).split(/[?#]/)[0]);
  }
  const bucket = s3Service.getBucketName();
  if (!bucket) return null;
  const host = parsed.hostname.toLowerCase();
  const objectPath = parsed.pathname.replace(/^\/+/, '');
  const awsHost = /^s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com$/;
  const virtualHosted = host.startsWith(`${bucket}.`) && awsHost.test(host.slice(bucket.length + 1));
  let key: string | null = null;
  if (virtualHosted || host === `${bucket}.r2.cloudflarestorage.com`) {
    key = objectPath;
  } else if (awsHost.test(host) && objectPath.startsWith(`${bucket}/`)) {
    key = objectPath.slice(bucket.length + 1);
  }
  return validStorageKey(key);
}

/** document_url values written by the old local-disk fallbacks (never in S3). */
function isLocalDocumentUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  return (
    /^https?:\/\/s3\.local\//i.test(url) ||
    /^\/?uploads\//i.test(url) ||
    /^\/api\/[a-z0-9_-]+\/storage\//i.test(url) ||
    /^\/api\/proxy\/image\?/i.test(url) ||
    url.startsWith('file:')
  );
}

function storageErrorKind(err: unknown): 'missing' | 'denied' | 'timeout' | 'other' {
  const e = err as { name?: string; code?: string; $metadata?: { httpStatusCode?: number } } | null;
  const name = `${e?.name ?? ''} ${e?.code ?? ''}`;
  const status = e?.$metadata?.httpStatusCode;
  if (/NoSuchKey|NotFound|ENOENT/.test(name) || status === 404) return 'missing';
  if (/AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|Credentials|Forbidden/.test(name) || status === 403) {
    return 'denied';
  }
  if (/Timeout|ETIMEDOUT|ECONNRESET|RequestTimeout/.test(name)) return 'timeout';
  return 'other';
}

/** Lifetime of a pre-signed preview link: long enough to load the document, short enough not to linger. */
export const PREVIEW_URL_TTL_SECONDS = 300;

/** Uploads in flight, so a double submit cannot store the same file twice. */
const uploadsInFlight = new Set<string>();

async function signRecordUrl(record: MedicalRecord): Promise<MedicalRecord> {
  return {
    ...record,
    fileName: repairFileName(record.fileName),
    documentUrl: `/api/medical-records/${record.id}/file`,
  };
}

export class MedicalRecordsService {
  async listRecords(query: ListMedicalRecordsQuery): Promise<MedicalRecordsListResponse> {
    const { records, total } = await medicalRecordsRepository.listRecords(query);

    const signedRecords = await Promise.all(records.map(signRecordUrl));
    const totalPages = Math.ceil(total / query.limit) || 1;

    return {
      records: signedRecords,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
      },
    };
  }

  async getRecordById(id: string): Promise<MedicalRecord> {
    const record = await medicalRecordsRepository.getRecordById(id);
    if (!record) {
      throw new NotFoundError('Medical record not found');
    }
    return signRecordUrl(record);
  }

  async getPatientDossier(patientId: string): Promise<PatientDossier> {
    const dossier = await medicalRecordsRepository.getPatientDossier(patientId);
    if (!dossier) {
      throw new NotFoundError('Patient not found');
    }

    const signedRecords = await Promise.all(dossier.records.map(signRecordUrl));

    return {
      ...dossier,
      records: signedRecords,
    };
  }

  async uploadMedicalRecord(input: UploadMedicalRecordInput): Promise<MedicalRecord> {
    const { patientId, testName, reportDate, file } = input;

    if (!file || !file.buffer) {
      throw new ValidationError('A document file is required.');
    }

    const mimeType = (file.mimetype || '').toLowerCase();
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
      throw new ValidationError('Invalid file type. Allowed formats: PDF, PNG, JPG, JPEG.');
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      throw new ValidationError('File size exceeds the 15MB limit.');
    }

    const effectiveReportDate =
      reportDate && reportDate.trim()
        ? reportDate.trim()
        : new Date().toISOString().split('T')[0]!;

    const inFlightKey = [patientId, file.originalname, file.size, testName.trim().toLowerCase(), effectiveReportDate].join('|');
    if (uploadsInFlight.has(inFlightKey)) {
      throw new ConflictError('This document is already being uploaded. Please wait for the upload to finish.');
    }
    uploadsInFlight.add(inFlightKey);
    try {
      return await this.storeMedicalRecord(input, mimeType, effectiveReportDate);
    } finally {
      uploadsInFlight.delete(inFlightKey);
    }
  }

  private async storeMedicalRecord(
    input: UploadMedicalRecordInput,
    mimeType: string,
    effectiveReportDate: string,
  ): Promise<MedicalRecord> {
    const { patientId, testName, notes, prescriptionLabTestId, isExternal, file, uploaderId, uploaderRole } = input;

    // Duplicate Prevention Check
    const duplicateCheck = await medicalRecordsRepository.checkDuplicateRecord({
      patientId,
      fileName: file.originalname || 'document',
      fileSize: file.size,
      testName: testName.trim(),
      reportDate: effectiveReportDate,
      prescriptionLabTestId: prescriptionLabTestId || null,
    });

    if (duplicateCheck?.isDuplicate && !input.allowDuplicate) {
      throw new ConflictError(
        'Duplicate record detected. A document with the same file or test name already exists for this patient.',
        { details: duplicateCheck.existingRecord },
      );
    }

    const sanitizedFileName = (file.originalname || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `lab_reports/${patientId}/${prescriptionLabTestId || 'external'}/${Date.now()}_${sanitizedFileName}`;

    const uploadResult = await uploadDocumentToS3(storageKey, file.buffer, mimeType);

    try {
      const record = await medicalRecordsRepository.insertRecord({
        patientId,
        prescriptionLabTestId: prescriptionLabTestId || null,
        fileName: file.originalname || 'medical_record',
        fileType: mimeType,
        fileSize: file.size,
        reportDate: effectiveReportDate,
        documentUrl: uploadResult.fileUrl,
        storageKey: uploadResult.key,
        notes: notes?.trim() || null,
        uploadedById: uploaderId,
        uploaderRole,
        isExternal: Boolean(isExternal || !prescriptionLabTestId),
        testName: testName.trim(),
      });

      // Fire-and-forget push notification to patient
      try {
        const { notificationService } = await import('@/modules/notifications/notification.service.js');
        void notificationService
          .sendToPatient(patientId, {
            type: 'LAB_REPORT_AVAILABLE',
            title: 'Medical Record Uploaded',
            body: `Your medical record for "${testName}" has been uploaded to your file.`,
            entityType: 'LAB_REPORT',
            entityId: record.id,
            route: 'LabTests',
            idempotencyKey: `medical_record:${record.id}`,
            data: {
              reportId: record.id,
              screen: 'LabTestDetails',
            },
          })
          .catch(() => { });
      } catch {
        // Notification failure must not block the response
      }

      return signRecordUrl(record);
    } catch (dbErr) {
      if (uploadResult.key) {
        try {
          await s3Service.deleteFile(uploadResult.key);
        } catch {
          // ignore cleanup failure
        }
      }
      throw dbErr;
    }
  }

  async updateMedicalRecord(
    id: string,
    updates: UpdateMedicalRecordBody
  ): Promise<MedicalRecord> {
    const existing = await medicalRecordsRepository.getRecordById(id);
    if (!existing) {
      throw new NotFoundError('Medical record not found');
    }

    const updated = await medicalRecordsRepository.updateRecord(id, updates);
    if (!updated) {
      throw new NotFoundError('Medical record not found');
    }

    // Only a real edit (the repository skips the UPDATE when nothing changed) bumps updatedAt.
    if (String(updated.updatedAt) !== String(existing.updatedAt)) {
      notifyLabReportUpdated({ id: updated.id, patientId: updated.patientId, updatedAt: updated.updatedAt });
    }

    return signRecordUrl(updated);
  }

  async deleteMedicalRecord(id: string): Promise<void> {
    const deleted = await medicalRecordsRepository.deleteRecord(id);
    if (!deleted) {
      throw new NotFoundError('Medical record not found');
    }

    if (deleted.storageKey) {
      try {
        await s3Service.deleteFile(deleted.storageKey);
      } catch (err) {
        console.warn(`[MedicalRecordsService] Error deleting file from S3:`, err);
      }
    }
  }

  async getDownloadUrl(id: string): Promise<{ downloadUrl: string; fileName: string; fileType: string }> {
    const record = await this.getRecordById(id);
    return {
      downloadUrl: `/api/medical-records/${record.id}/file?download=true`,
      fileName: record.fileName,
      fileType: record.fileType,
    };
  }

  /**
   * The record's document, streamed from S3 through the API. The object is
   * always read from the configured bucket by key; document_url is never
   * fetched, so a stored URL cannot point the server anywhere else.
   */
  async getRecordStream(id: string): Promise<{
    stream: Readable;
    mimeType: string;
    fileName: string;
    inlineAllowed: boolean;
    key: string;
  }> {
    const record = await medicalRecordsRepository.getRecordById(id);
    if (!record) {
      throw new NotFoundError('Medical record');
    }

    const fileName = repairFileName(record.fileName || `${record.testName || 'medical_record'}.pdf`);
    const documentUrl = record.documentUrl || '';
    const key = validStorageKey(record.storageKey) ?? keyFromBucketUrl(documentUrl);
    const otherBucket = /^https:\/\//i.test(documentUrl) && !isLocalDocumentUrl(documentUrl) && !keyFromBucketUrl(documentUrl);

    // A record saved by the old local-disk fallback must not be served from disk.
    if (!key || (isLocalDocumentUrl(documentUrl) && s3Service.hasLocalFile(key))) {
      throw new ConflictError(REQUIRES_MIGRATION_MESSAGE, { details: { requiresMigration: true } });
    }

    let object: { stream: Readable; contentType: string };
    try {
      object = await s3Service.getObjectStream(key);
    } catch (err) {
      const kind = storageErrorKind(err);
      logger.warn({ recordId: id, kind, cause: err instanceof Error ? err.message : String(err) }, '[MedicalRecordsService] S3 read failed');
      if (kind === 'missing') {
        if (otherBucket || isLocalDocumentUrl(documentUrl)) {
          throw new ConflictError(REQUIRES_MIGRATION_MESSAGE, { details: { requiresMigration: true } });
        }
        throw new NotFoundError('Document file in S3');
      }
      if (kind === 'timeout') {
        throw new ServiceUnavailableError('Document storage did not respond in time. Please try again.');
      }
      throw new ServiceUnavailableError('The document could not be retrieved from storage right now. Please try again later.');
    }

    // Serve only the types this module accepts; anything else is downloaded, never rendered.
    const declared = (record.fileType || '').toLowerCase();
    const fromStorage = (object.contentType || '').split(';')[0]!.trim().toLowerCase();
    const mimeType = ALLOWED_MIME_TYPES.includes(declared)
      ? declared
      : ALLOWED_MIME_TYPES.includes(fromStorage)
        ? fromStorage
        : 'application/octet-stream';

    return { stream: object.stream, mimeType, fileName, inlineAllowed: mimeType !== 'application/octet-stream', key };
  }

  /**
   * A short-lived pre-signed S3 link for viewing the record's document, issued
   * only after the caller passed the route's login and permission checks. The
   * object is first opened exactly as the streaming endpoint does, so a record
   * that is missing from S3 or needs migration fails here with the same error.
   * `url` is null when no direct S3 link can be given (a type that must not be
   * rendered, or a legacy file still served from the server); the client then
   * uses the streaming endpoint instead.
   */
  async getPreviewUrl(id: string): Promise<{ url: string | null; expiresIn: number; fileName: string; fileType: string }> {
    const doc = await this.getRecordStream(id);
    doc.stream.destroy();
    const base = { expiresIn: PREVIEW_URL_TTL_SECONDS, fileName: doc.fileName, fileType: doc.mimeType };
    if (!doc.inlineAllowed) return { url: null, ...base };
    const signed = await s3Service.getReadUrl(doc.key, PREVIEW_URL_TTL_SECONDS);
    return { url: /^https:\/\//i.test(signed) ? signed : null, ...base };
  }
}

/**
 * Upload a medical document with the existing S3 upload method, keeping S3 as
 * the only storage. That method also writes a local safety copy and, when the
 * cloud call fails, returns a local proxy URL instead of throwing. The copy is
 * removed straight away, and anything other than an S3 URL in the configured
 * bucket is treated as a failed upload, so the caller never saves a record.
 */
export async function uploadDocumentToS3(
  storageKey: string,
  buffer: Buffer,
  mimeType: string,
): Promise<{ fileUrl: string; key: string }> {
  let uploadResult: { fileUrl: string; key: string } | null = null;
  let uploadError: unknown = null;
  try {
    uploadResult = await s3Service.uploadBuffer(storageKey, buffer, mimeType);
  } catch (err) {
    uploadError = err;
  } finally {
    await removeLocalCopy(storageKey);
  }
  if (!uploadResult || keyFromBucketUrl(uploadResult.fileUrl) !== storageKey) {
    logger.error(
      { storageKey, cause: uploadError instanceof Error ? uploadError.message : uploadResult?.fileUrl },
      '[MedicalRecords] S3 upload failed; record not saved',
    );
    throw new ServiceUnavailableError(
      'The document could not be uploaded to S3, so the medical record was not saved. Please try again.',
    );
  }
  return uploadResult;
}

/** Remove the local safety copy the shared upload method writes before the S3 call. */
async function removeLocalCopy(storageKey: string): Promise<void> {
  const localPath = s3Service.getLocalFilePath(storageKey);
  try {
    await fs.promises.unlink(localPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn({ storageKey, cause: String(err) }, '[MedicalRecordsService] Could not remove local copy');
    }
  }
  // Drop the now-empty <patient>/<folder> directories it created (rmdir never removes a non-empty one).
  let dir = path.dirname(localPath);
  for (let level = 0; level < 2; level++) {
    try {
      await fs.promises.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

export const medicalRecordsService = new MedicalRecordsService();
