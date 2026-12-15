import { env } from '@/config/env.js';
import { logger } from '@/lib/logger.js';
import { isPrivateKey, normalizeStorageKey } from '@/modules/s3/fileAccess.js';
import { s3Service } from '@/modules/s3/s3.service.js';

/** Storage keys saved on their own, without a URL around them. */
const BARE_KEY =
  /^\/?(?:lab_reports|medical-documents|staff_documents|prescriptions|chats?|uploads|patient-profiles|avatars|branding)\//i;

const STORAGE_HOST = /^https?:\/\/(?:[^/?#@]+\.)?(?:amazonaws\.com|r2\.cloudflarestorage\.com)\//i;
const OLD_LOCAL_PATH = /^(?:https?:\/\/[^/?#]+)?\/uploads\/([^?#]+)/i;

/** What a link through our image proxy points at; any other URL unchanged. */
function unwrapProxyUrl(url: string): string {
  let target = url;
  // Old builds wrapped one proxy link in another.
  for (let depth = 0; depth < 5; depth++) {
    const query = /^(?:https?:\/\/[^/]+)?\/api\/proxy\/image\?(.*)$/i.exec(target)?.[1];
    const params = new URLSearchParams(query);
    const inner = params.get('key') ?? params.get('url');
    if (!inner) break;
    target = inner.trim();
  }
  return target;
}

/** The storage key inside a stored S3 URL, proxy link or bare key, else null. */
export function storageKeyFromUrl(url: string): string | null {
  try {
    const inner = unwrapProxyUrl(url);
    if (inner !== url) return storageKeyFromUrl(inner);

    // Links saved while R2_PUBLIC_URL was still handed out.
    const publicBase = env.R2_PUBLIC_URL.replace(/\/+$/, '');
    if (publicBase && url.startsWith(`${publicBase}/`)) {
      return decodeURIComponent(url.slice(publicBase.length + 1).split(/[?#]/)[0] ?? '') || null;
    }

    // Files once served from disk as `/uploads/<key>`. Only the medical folders are
    // certain to map to a key; photos keep working through the /uploads route.
    const local = OLD_LOCAL_PATH.exec(url);
    if (local?.[1] && !STORAGE_HOST.test(url)) {
      const localKey = safeDecode(local[1]);
      return isPrivateKey(localKey) ? normalizeStorageKey(localKey) : null;
    }
    if (!/^https?:\/\//i.test(url)) {
      return BARE_KEY.test(url) ? url.replace(/^\/+/, '') : null;
    }
    if (!STORAGE_HOST.test(url)) return null;
    return withoutBucket(decodeURIComponent(new URL(url).pathname.slice(1))) || null;
  } catch {
    return null;
  }
}

/** Path-style URLs (`https://s3.<region>.amazonaws.com/<bucket>/<key>`) start with the bucket. */
function withoutBucket(key: string): string {
  const bucket = s3Service.getBucketName();
  return bucket && key.startsWith(`${bucket}/`) ? key.slice(bucket.length + 1) : key;
}

/**
 * A fresh link, valid for up to 15 minutes, for a file URL saved in the database.
 *
 * The saved URL may itself be a signed link that has expired, so a signature in
 * it is never reused. URLs that are not our storage are returned unchanged.
 *
 * Only pass URLs the caller is already allowed to see: whatever key is in the
 * URL gets signed.
 */
export async function signStoredUrl(url: string): Promise<string>;
export async function signStoredUrl(url: string | null | undefined): Promise<string | null>;
export async function signStoredUrl(url: string | null | undefined): Promise<string | null> {
  const trimmed = url?.trim();
  if (!trimmed) return null;

  const key = storageKeyFromUrl(trimmed);
  if (key) {
    try {
      return await s3Service.getReadUrl(key);
    } catch (err) {
      logger.warn({ err }, 'Could not sign a stored file URL');
      return trimmed;
    }
  }

  return trimmed;
}

/**
 * The same for profile photos. Users choose their own photo URL, so one that
 * points into a medical folder is refused instead of signed.
 */
export async function signPhotoUrl(url: string | null | undefined): Promise<string | null> {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  const key = storageKeyFromUrl(trimmed) ?? safeDecode(trimmed.split(/[?#]/)[0] ?? '');
  return isPrivateKey(key) ? null : signStoredUrl(trimmed);
}

/**
 * The keys a saved URL, path or key may be stored under, best guess first. Some
 * keys start with `uploads/` and some do not, and old references got it wrong
 * both ways. Empty for URLs that are not our storage.
 */
export function storageKeyCandidates(reference: string): string[] {
  const target = unwrapProxyUrl(reference.trim());
  const local = OLD_LOCAL_PATH.exec(target)?.[1];
  if (/^https?:/i.test(target)) {
    const isOldLocal = local !== undefined && !STORAGE_HOST.test(target);
    const key = isOldLocal ? null : storageKeyFromUrl(target);
    if (key) return [normalizeStorageKey(key)];
    if (!isOldLocal) return [];
  }
  const key = normalizeStorageKey(
    safeDecode(local ?? target.split(/[?#]/)[0] ?? '').replace(/^\/?api\/[a-z0-9_-]+\/storage\//i, ''),
  );
  if (!key) return [];
  return key.startsWith('uploads/') ? [key, key.slice('uploads/'.length)] : [key, `uploads/${key}`];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
