import type { Request, Response } from 'express';
import { s3Service } from '@/modules/s3/s3.service.js';

/**
 * Universal Image Proxy
 * Fetches and streams images from AWS S3, Google Drive, or any external URL
 * bypassing CORS, hotlink protection, and private bucket access issues.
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

  // A. Check if raw parameter is a direct local file or storage key
  const cleanKey = decodeURIComponent(rawUrl)
    .replace(/^\/api\/[a-z0-9_-]+\/storage\//i, '')
    .replace(/^\/uploads\//, '');
  if (s3Service.hasLocalFile(cleanKey) || s3Service.hasLocalFile(rawUrl)) {
    const keyToUse = s3Service.hasLocalFile(cleanKey) ? cleanKey : rawUrl;
    try {
      const { stream, contentType } = await s3Service.getObjectStream(keyToUse);
      res.setHeader('Content-Type', contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Access-Control-Allow-Origin', '*');
      stream.pipe(res);
      return;
    } catch {
      // fallback
    }
  }

  // Handle Google Drive file share links
  const gDriveMatch = rawUrl.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]+)/i);
  if (gDriveMatch && gDriveMatch[1]) {
    rawUrl = `https://lh3.googleusercontent.com/d/${gDriveMatch[1]}`;
  }

  // Helper to stream S3 / local key directly
  const tryStreamS3Key = async (rawKey: string): Promise<boolean> => {
    try {
      const cleanKey = decodeURIComponent(rawKey).replace(/^\/+/, '');
      const { stream, contentType } = await s3Service.getObjectStream(cleanKey);
      res.setHeader('Content-Type', contentType || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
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
      return true;
    } catch (err) {
      console.warn('[proxyImage] getObjectStream failed for S3 key:', rawKey, err);
      try {
        const cleanKey = decodeURIComponent(rawKey).replace(/^\/+/, '');
        const signedUrl = await s3Service.getReadUrl(cleanKey, 86400);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.redirect(signedUrl);
        return true;
      } catch (signErr) {
        console.warn('[proxyImage] getReadUrl fallback also failed:', signErr);
        return false;
      }
    }
  };

  // 1. AWS S3 URL handling
  if (rawUrl.includes('amazonaws.com')) {
    const parts = rawUrl.split('.amazonaws.com/');
    if (parts[1]) {
      let key = parts[1].split('?')[0] || '';
      const currentBucket = s3Service.getBucketName();
      if (currentBucket && key.startsWith(`${currentBucket}/`)) {
        key = key.slice(currentBucket.length + 1);
      }
      if (key && (await tryStreamS3Key(key))) {
        return;
      }
    }
  }

  // 1b. Direct storage key or local path handling (e.g. branding/logos/...)
  if (
    rawUrl.startsWith('branding/') ||
    rawUrl.startsWith('/branding/') ||
    rawUrl.startsWith('uploads/') ||
    rawUrl.startsWith('/uploads/') ||
    (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))
  ) {
    const key = rawUrl.replace(/^\/?(uploads\/)?/, '');
    if (key && (await tryStreamS3Key(key))) {
      return;
    }
  }

  // 2. External HTTP/HTTPS URL handling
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
            res.setHeader('Content-Type', imgType);
            res.setHeader('Cache-Control', 'public, max-age=86400');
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

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(buffer);
  } catch (err: any) {
    res.status(502).send(`Proxy fetch failed: ${err.message}`);
  }
}
