import type { Request, Response } from 'express';

import { setFileResponseHeaders } from '@/http/fileResponse.js';
import { logger } from '@/lib/logger.js';
import { isPrivateKey } from '@/modules/s3/fileAccess.js';
import { storageKeyCandidates, storageKeyFromUrl } from '@/modules/s3/signStoredUrl.js';
import { openStoredFile, sendStoredFile } from '@/modules/s3/storedFile.js';

const SIGNED_S3_URL = /^https?:\/\/.*[?&]X-Amz-Signature=/i;

/**
 * Universal Image Proxy
 * Fetches and streams images from AWS S3, Google Drive, or any external URL
 * bypassing CORS, hotlink protection, and private bucket access issues.
 *
 * There is no login here, so medical files (see isPrivateKey) are only served
 * through a signed S3 link, which S3 itself checks. Photos and logos are served to anyone.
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
  for (let depth = 0; depth < 5 && /\/api\/proxy\/image\?/i.test(rawUrl); depth++) {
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

  // Handle Google Drive file share links
  const gDriveMatch = rawUrl.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]+)/i);
  if (gDriveMatch && gDriveMatch[1]) {
    rawUrl = `https://lh3.googleusercontent.com/d/${gDriveMatch[1]}`;
  }

  // 1. Files in our storage
  const isSignedS3Url = SIGNED_S3_URL.test(rawUrl);
  if (storageKeyCandidates(rawUrl).some(isPrivateKey)) {
    // A signed link is fetched below as it is, so S3 refuses an expired one.
    if (!isSignedS3Url) {
      res.status(403).send('This link is invalid or has expired.');
      return;
    }
  } else {
    const file = await openStoredFile(rawUrl);
    if (file) {
      sendStoredFile(res, file);
      return;
    }
    if (!/^https?:\/\//i.test(rawUrl) || storageKeyFromUrl(rawUrl)) {
      res.status(404).send('Image not found');
      return;
    }
  }

  // 2. External HTTP/HTTPS URL handling
  const externalCacheControl = isSignedS3Url
    ? 'private, no-store'
    : 'private, max-age=3600';
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      res.status(400).send('Unsupported protocol');
      return;
    }

    const response = await fetch(rawUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Referer: parsed.origin,
      },
      redirect: 'follow',
    });

    if (!response.ok) {
      res.status(response.status).send(`Failed to fetch image: ${response.statusText}`);
      return;
    }

    const contentType = response.headers.get('content-type') || 'image/jpeg';

    // If an HTML preview/share page is returned, attempt to extract image meta tags or Google Image share target
    if (contentType.includes('text/html')) {
      const htmlText = await response.text();
      let extractedUrl: string | null = null;

      // Check Google Image search redirect/embed param
      const imgUrlMatch = htmlText.match(/imgurl=([^&"'\s<>]+)/i);
      if (imgUrlMatch && imgUrlMatch[1]) {
        extractedUrl = decodeURIComponent(imgUrlMatch[1]);
      } else {
        const ogMatch =
          htmlText.match(/<meta\s+[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
          htmlText.match(/<meta\s+[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
        if (ogMatch && ogMatch[1]) {
          extractedUrl = ogMatch[1].replace(/&amp;/g, '&');
        }
      }

      if (extractedUrl) {
        try {
          const imgRes = await fetch(extractedUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              Accept: 'image/*',
            },
            redirect: 'follow',
          });
          if (imgRes.ok) {
            const imgType = imgRes.headers.get('content-type') || 'image/jpeg';
            const buffer = Buffer.from(await imgRes.arrayBuffer());
            setFileResponseHeaders(res, imgType);
            res.setHeader('Cache-Control', externalCacheControl);
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.send(buffer);
            return;
          }
        } catch {
          // ignore
        }
      }
      res.status(400).send('URL returned HTML without an embeddable image');
      return;
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    setFileResponseHeaders(res, contentType);
    res.setHeader('Cache-Control', externalCacheControl);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(buffer);
  } catch (err) {
    logger.error({ err }, '[Proxy] Fetch failed');
    res.status(502).send('Proxy fetch failed');
  }
}
