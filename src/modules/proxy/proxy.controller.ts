import type { Request, Response } from 'express';

import { env } from '@/config/env.js';
import { pool } from '@/db/pool.js';
import { ForbiddenError, UnauthorizedError } from '@/http/errors.js';
import { prescriptionsService } from '@/modules/prescriptions/prescriptions.service.js';
import { rbacService } from '@/modules/rbac/rbac.service.js';
import { s3Service } from '@/modules/s3/s3.service.js';

const SHARED_AUTHENTICATED_PREFIXES = [
  'branding/',
  'prescription_templates/',
  'hospital_logos/',
  'avatars/',
  'doctors/',
  'doctor_avatars/',
  'doctor-profiles/',
  'medicines/',
  'general/',
];

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function hasUnsafeKeyCharsOrTraversal(raw: string): boolean {
  if (!raw || raw.includes('\0')) return true;
  if (/^file:/i.test(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\')) return true;
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/');
  return segments.some((seg) => seg === '.' || seg === '..');
}

function extractStorageKey(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed || hasUnsafeKeyCharsOrTraversal(trimmed)) return null;

  const decoded = safeDecode(trimmed);
  if (!decoded || hasUnsafeKeyCharsOrTraversal(decoded)) return null;

  let candidate = decoded.trim();

  // Only accept http(s) URLs that point to our own S3/R2 bucket or app proxy/storage paths.
  // Arbitrary external or internal URLs are rejected (no open SSRF fetch proxy).
  if (/^https?:\/\//i.test(candidate)) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    const bucket = s3Service.getBucketName();
    let r2PublicOrigin: string | null = null;
    if (env.R2_PUBLIC_URL?.trim()) {
      try {
        r2PublicOrigin = new URL(env.R2_PUBLIC_URL.trim()).origin;
      } catch {
        r2PublicOrigin = null;
      }
    }

    const isAwsS3 = host === 'amazonaws.com' || host.endsWith('.amazonaws.com');
    const isR2Storage = host.endsWith('.cloudflarestorage.com') || (r2PublicOrigin !== null && parsed.origin === r2PublicOrigin);
    const isOwnLocalStoragePath =
      (host === 'localhost' || host === '127.0.0.1' || parsed.origin === env.APP_URL) &&
      (/^\/(?:uploads|branding)\//i.test(parsed.pathname) ||
        /^\/api\/(?:proxy\/image|patients\/proxy-image|[a-z0-9_-]+\/storage\/)/i.test(parsed.pathname));

    if (isAwsS3 || isR2Storage) {
      let pathnameKey = safeDecode(parsed.pathname)?.replace(/^\/+/, '') ?? '';
      if (!pathnameKey || hasUnsafeKeyCharsOrTraversal(pathnameKey)) return null;
      if (bucket && pathnameKey.startsWith(`${bucket}/`)) {
        pathnameKey = pathnameKey.slice(bucket.length + 1);
      }
      candidate = pathnameKey;
    } else if (isOwnLocalStoragePath) {
      if (
        /^\/api\/(?:proxy\/image|patients\/proxy-image)/i.test(parsed.pathname)
      ) {
        const inner = parsed.searchParams.get('key') || parsed.searchParams.get('url');
        if (!inner) return null;
        return extractStorageKey(inner);
      }
      candidate = parsed.pathname;
    } else {
      return null;
    }
  }

  candidate = candidate
    .replace(/\\/g, '/')
    .replace(/^\/api\/[a-z0-9_-]+\/storage\//i, '')
    .replace(/^\/+/, '');

  if (!candidate || hasUnsafeKeyCharsOrTraversal(candidate)) return null;

  const finalSegments = candidate.split('/').filter(Boolean);
  if (finalSegments.length === 0 || finalSegments.some((seg) => seg === '.' || seg === '..')) {
    return null;
  }

  return finalSegments.join('/');
}

async function doesUserOwnPatientId(userId: string, candidatePatientId: string): Promise<boolean> {
  if (!candidatePatientId) return false;
  if (candidatePatientId === userId) return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM patients
      WHERE (id::text = $1 OR user_account_id::text = $1 OR user_id::text = $1)
        AND (id::text = $2 OR user_account_id::text = $2 OR user_id::text = $2)
      LIMIT 1`,
    [candidatePatientId, userId],
  );
  return rows.length > 0;
}

async function assertCallerCanAccessKey(
  user: NonNullable<Request['user']>,
  storageKey: string,
): Promise<void> {
  const withoutUploads = storageKey.replace(/^uploads\//i, '');
  const lower = withoutUploads.toLowerCase();
  const roleName = user.rbacRole || user.role;
  const isPatient =
    user.role === 'patient' && (user.rbacRole || user.role).trim().toUpperCase() === 'PATIENT';

  // 1. Shared UI assets (hospital branding logos, template logos, doctor/medicine catalog images)
  if (SHARED_AUTHENTICATED_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return;
  }

  // 1b. Referral profile photos (referral-profiles/...)
  if (lower.startsWith('referral-profiles/')) {
    if (isPatient) {
      throw new ForbiddenError('You do not have permission to access referral profile images.');
    }
    const allowed = await rbacService.hasPermission(roleName, 'REFERRALS', 'read', [
      'HOSPITALS',
      'DOCTORS',
    ]);
    if (!allowed) {
      throw new ForbiddenError('You do not have permission to access referral profile images.');
    }
    return;
  }

  // 2. Patient profile avatars (patient-profiles/<ownerId>/...)
  if (lower.startsWith('patient-profiles/')) {
    if (!isPatient) {
      const allowed = await rbacService.hasPermission(roleName, 'PATIENTS', 'read', [
        'APPOINTMENTS',
        'TODAYS_SCHEDULE',
        'PRESCRIPTIONS',
      ]);
      if (allowed) return;
    }

    const parts = withoutUploads.split('/');
    const ownerSegment = parts.length >= 3 ? parts[1] : undefined;
    if (ownerSegment && (await doesUserOwnPatientId(user.id, ownerSegment))) {
      return;
    }

    const { rows } = await pool.query(
      `SELECT 1 FROM patients
        WHERE (id::text = $1 OR user_account_id::text = $1 OR user_id::text = $1)
          AND profile_image_url IS NOT NULL
          AND POSITION($2 IN profile_image_url) > 0
        LIMIT 1`,
      [user.id, withoutUploads],
    );
    if (rows.length > 0) return;

    throw new ForbiddenError('You do not have permission to access this profile image.');
  }

  // 3. Patient medical documents & lab reports (lab_reports/<patientId>/..., medical-documents/<patientId>/...)
  if (lower.startsWith('lab_reports/') || lower.startsWith('medical-documents/')) {
    if (!isPatient) {
      const allowed = await rbacService.hasPermission(roleName, 'MEDICAL_RECORDS', 'read', [
        'PATIENTS',
        'PATIENT_TIMELINES',
        'PRESCRIPTIONS',
        'LABS',
        'LAB_SERVICES',
      ]);
      if (!allowed) {
        throw new ForbiddenError('You do not have permission to access this medical document.');
      }
      return;
    }

    const patientSegment = withoutUploads.split('/')[1] || '';
    if (await doesUserOwnPatientId(user.id, patientSegment)) {
      return;
    }

    throw new ForbiddenError('You do not have permission to access this medical document.');
  }

  // 4. Prescriptions (prescriptions/...)
  if (lower.startsWith('prescriptions/')) {
    if (!isPatient) {
      const allowed = await rbacService.hasPermission(roleName, 'PRESCRIPTIONS', 'read', [
        'APPOINTMENTS',
        'TODAYS_SCHEDULE',
        'PATIENTS',
      ]);
      if (!allowed) {
        throw new ForbiddenError('You do not have permission to access this prescription file.');
      }
      return;
    }

    const { rows } = await pool.query(
      `SELECT id, patient_id FROM prescriptions
        WHERE (prescription_url IS NOT NULL AND POSITION($1 IN prescription_url) > 0)
           OR (image_url IS NOT NULL AND POSITION($1 IN image_url) > 0)
        LIMIT 5`,
      [withoutUploads],
    );
    for (const rx of rows) {
      const allowed = await prescriptionsService.canAccessPrescription(user.id, roleName, rx);
      if (allowed) return;
    }

    throw new ForbiddenError('You do not have permission to access this prescription file.');
  }

  // 5. Staff documents (staff_documents/<staffId>/...)
  if (lower.startsWith('staff_documents/')) {
    if (isPatient) {
      throw new ForbiddenError('You do not have permission to access staff documents.');
    }
    const allowed = await rbacService.hasPermission(roleName, 'STAFF', 'read', ['ATTENDANCE']);
    if (allowed) return;

    const staffSegment = withoutUploads.split('/')[1] || '';
    if (staffSegment) {
      const { rows } = await pool.query(
        `SELECT 1 FROM staff WHERE id::text = $1 AND user_account_id::text = $2 LIMIT 1`,
        [staffSegment, user.id],
      );
      if (rows.length > 0) return;
    }

    throw new ForbiddenError('You do not have permission to access this staff document.');
  }

  // 6. Chat attachments (chat/<conversationId>/...)
  if (lower.startsWith('chat/')) {
    const conversationId = withoutUploads.split('/')[1] || '';
    if (conversationId) {
      const { rows } = await pool.query(
        `SELECT 1
         FROM chat_conversations c
         LEFT JOIN patients p ON c.patient_id = p.id
         LEFT JOIN doctors d ON c.doctor_id = d.id
         WHERE c.id::text = $1
           AND (
             c.patient_id::text = $2
             OR p.user_account_id::text = $2
             OR p.user_id::text = $2
             OR c.doctor_id::text = $2
             OR d.user_account_id::text = $2
           )
         LIMIT 1`,
        [conversationId, user.id],
      );
      if (rows.length > 0) return;
    }

    if (!isPatient) {
      const allowed = await rbacService.hasPermission(roleName, 'CHAT', 'read', [
        'SUPPORT',
        'PATIENT_SUPPORT',
        'DOCTOR_SUPPORT',
      ]);
      if (allowed) return;
    }

    throw new ForbiddenError('You do not have permission to access this chat attachment.');
  }

  throw new ForbiddenError('Access denied for the requested storage key.');
}

/**
 * Authenticated Storage Proxy
 * Streams authorized media/document keys from our configured S3/R2 storage bucket
 * (never from the container disk).
 */
export async function proxyImage(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new UnauthorizedError('Authentication required.');
  }

  const urlParam = req.query['url'] || req.query['key'] || req.params['key'];
  if (!urlParam || typeof urlParam !== 'string') {
    res.status(400).send('URL or key parameter is required');
    return;
  }

  const cleanKey = extractStorageKey(urlParam);
  if (!cleanKey) {
    res.status(400).send('Invalid or disallowed storage key/URL');
    return;
  }

  await assertCallerCanAccessKey(req.user, cleanKey);

  // Object storage only. Stored keys exist both with and without the historical
  // `uploads/` prefix, so try the exact key first, then the other form.
  const keyCandidates = cleanKey.startsWith('uploads/')
    ? [cleanKey, cleanKey.replace(/^uploads\//, '')]
    : [cleanKey, `uploads/${cleanKey}`];

  let keyToStream = cleanKey;
  try {
    let found: Awaited<ReturnType<typeof s3Service.getObjectStream>> | null = null;
    let lastErr: unknown = null;
    for (const candidate of keyCandidates) {
      try {
        found = await s3Service.getObjectStream(candidate);
        keyToStream = candidate;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!found) throw lastErr ?? new Error('Object not found');
    const { stream, contentType } = found;
    res.setHeader('Content-Type', contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (typeof (stream as any).pipe === 'function') {
      (stream as any).pipe(res);
    } else if (typeof (stream as any).transformToByteArray === 'function') {
      const bytes = await (stream as any).transformToByteArray();
      res.send(Buffer.from(bytes));
    } else {
      for await (const chunk of stream as any) {
        res.write(chunk);
      }
      res.end();
    }
    return;
  } catch {
    try {
      const signedUrl = await s3Service.getReadUrl(keyToStream, 3600);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.redirect(signedUrl);
      return;
    } catch {
      res.status(404).send('Requested media object was not found');
    }
  }
}
