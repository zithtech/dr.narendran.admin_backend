/** The longest any link to a stored file stays valid: 15 minutes. */
export const READ_URL_TTL_SECONDS = 15 * 60;

/** Folders that hold medical or personal documents. Photos and logos are not listed. */
const PRIVATE_FOLDER =
  /(?:^|\/)(?:lab_reports|medical-documents|staff_documents|prescriptions|chats?)\//i;

/**
 * One spelling per key, without `..` segments, so that a key cannot be written
 * in a way that skips the private-folder check or leaves the uploads folder.
 */
export function normalizeStorageKey(key: string): string {
  return key
    .split(/[\\/]+/)
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/');
}

/** True for medical documents, which are only served through a signed S3 link. */
export function isPrivateKey(key: string): boolean {
  return PRIVATE_FOLDER.test(normalizeStorageKey(key));
}

/** Folders that hold photos, logos and template images. */
const IMAGE_FOLDER =
  /^(?:uploads|branding|avatars|patient-profiles|doctors|prescription_templates)\//i;

/** True for a key in a photo or logo folder, outside every private folder. */
export function isImageKey(key: string): boolean {
  const normalized = normalizeStorageKey(key);
  return IMAGE_FOLDER.test(normalized) && !isPrivateKey(normalized);
}

/** Medical files are never cached. Photos and logos only in the viewer's own browser. */
export function cacheControlForKey(key: string): string {
  return isPrivateKey(key) ? 'private, no-store' : 'private, max-age=3600';
}
