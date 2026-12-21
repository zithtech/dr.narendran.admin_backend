import type {Request, Response} from 'express';

import {setFileResponseHeaders} from '@/http/fileResponse.js';
import {logger} from '@/lib/logger.js';
import {isImageKey, isPrivateKey} from '@/modules/s3/fileAccess.js';
import {s3Service} from '@/modules/s3/s3.service.js';
import {
  storageKeyCandidates,
  storageKeyFromUrl,
} from '@/modules/s3/signStoredUrl.js';
import {openStoredFile, sendStoredFile} from '@/modules/s3/storedFile.js';

const SIGNED_S3_URL = /[?&]X-Amz-Signature=/i;
/** Any "scheme:" prefix: http, https, file, ftp, gopher, data, ... */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** A signed object is streamed through memory; refuse anything larger. */
const MAX_SIGNED_FETCH_BYTES = 25 * 1024 * 1024;
const SIGNED_FETCH_TIMEOUT_MS = 15_000;

/**
 * Storage proxy: streams files from OUR bucket only.
 *
 * It never fetches a URL on a caller's behalf. The server can reach hosts the
 * caller cannot (cloud metadata at 169.254.169.254, localhost, the private
 * network), so fetching caller-supplied URLs is server-side request forgery.
 * Accepted references are:
 *
 *  - a storage key, or a storage / old /uploads URL that maps to one: read
 *    from our bucket with the SDK (the URL's host is never contacted).
 *    Medical files (isPrivateKey) are refused here, as before;
 *  - a presigned link to a medical file, fetched only when it addresses our
 *    own bucket by exact host (s3Service.isOwnBucketUrl), with redirects
 *    refused, so S3 itself checks the signature and expiry.
 *
 * A request signed in by the token in its URL (requireMediaAuth) gets images from
 * the photo and logo folders only (isImageKey), never a medical file.
 *
 * Any other absolute URL (other sites, Google Drive, internal hosts, file:)
 * gets 400. The web admin loads third-party images directly, not through here.
 */
export async function proxyImage(req: Request, res: Response): Promise<void> {
  const urlParam = req.query['url'] || req.query['key'] || req.params['key'];
  if (!urlParam || typeof urlParam !== 'string') {
    res.status(400).send('URL query parameter is required');
    return;
  }

  let rawUrl = urlParam.trim();
  if (!rawUrl) {
    res.status(400).send('Empty URL provided');
    return;
  }

  // Links saved by older builds can wrap one proxy URL inside another
  // (…/api/proxy/image?url=https://<api>/api/proxy/image?url=…). Unwrap them so
  // the image is read from storage instead of the API calling itself.
  for (
    let depth = 0;
    depth < 5 && /\/api\/proxy\/image\?/i.test(rawUrl);
    depth++
  ) {
    let inner: string | null;
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      inner = parsed.searchParams.get('url') || parsed.searchParams.get('key');
    } catch {
      inner = null;
    }
    if (!inner || inner === rawUrl) break;
    rawUrl = inner.trim();
  }

  // A reference that tries to leave its folder is refused outright, rather than
  // normalised into some other key and looked up.
  if (isTraversalAttempt(rawUrl)) {
    res.status(400).send('Invalid file reference.');
    return;
  }

  // An absolute URL must be http(s) and one of ours: a storage URL that maps to
  // a key, or an old /uploads link. Nothing else is looked up, let alone fetched.
  if (
    HAS_SCHEME.test(rawUrl) &&
    (!/^https?:\/\//i.test(rawUrl) ||
      (!storageKeyFromUrl(rawUrl) && storageKeyCandidates(rawUrl).length === 0))
  ) {
    res
      .status(400)
      .send("Only files from this service's storage can be loaded here.");
    return;
  }

  if (storageKeyCandidates(rawUrl).some(isPrivateKey)) {
    // Never with the token of an image URL, not even through a signed link.
    if (req.isMediaUrlToken) {
      res.status(403).send('This link can only open images.');
      return;
    }
    // Medical files need a live signed link to our own bucket; S3 checks it.
    if (!SIGNED_S3_URL.test(rawUrl) || !s3Service.isOwnBucketUrl(rawUrl)) {
      res.status(403).send('This link is invalid or has expired.');
      return;
    }
    await sendSignedObject(rawUrl, res);
    return;
  }

  const file = await openStoredFile(rawUrl);
  if (file) {
    if (
      req.isMediaUrlToken &&
      !(isImageKey(file.key) && /^image\//i.test(file.contentType))
    ) {
      file.stream.destroy();
      res.status(403).send('This link can only open images.');
      return;
    }
    sendStoredFile(res, file);
    return;
  }
  res.status(404).send('Image not found');
}

/**
 * `.` or `..` path segments, backslashes (Windows and UNC paths) or a NUL byte
 * in the path part of a reference. The query string of a signed link is not
 * checked: it is S3's to interpret.
 */
function isTraversalAttempt(reference: string): boolean {
  const path = reference.split('?')[0] ?? '';
  if (/[\\\0]/.test(path)) return true;
  return path.split('/').some((segment) => segment === '.' || segment === '..');
}

/** Streams a presigned object from our bucket. Caller has checked the host. */
async function sendSignedObject(
  signedUrl: string,
  res: Response,
): Promise<void> {
  try {
    const response = await fetch(signedUrl, {
      // A redirect could lead anywhere; our bucket never needs one.
      redirect: 'error',
      signal: AbortSignal.timeout(SIGNED_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      // 403 from S3 = bad or expired signature; do not echo S3's body.
      res
        .status(response.status === 404 ? 404 : 403)
        .send('This link is invalid or has expired.');
      return;
    }

    const declaredLength = Number(response.headers.get('content-length') ?? 0);
    if (declaredLength > MAX_SIGNED_FETCH_BYTES) {
      res.status(413).send('File is too large to preview.');
      return;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_SIGNED_FETCH_BYTES) {
      res.status(413).send('File is too large to preview.');
      return;
    }

    setFileResponseHeaders(res, response.headers.get('content-type'));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(buffer);
  } catch (err) {
    logger.error({err}, '[Proxy] Signed storage fetch failed');
    res.status(502).send('Could not load the file from storage.');
  }
}
