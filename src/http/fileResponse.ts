import type { ServerResponse } from 'node:http';

/** Types passed through as they are. Everything else (HTML, XML, unknown) is sent as a plain download. */
const PASS_THROUGH = /^(image|audio|video)\/|^application\/pdf$|^text\/(plain|csv)$/;

/**
 * Headers for any response whose body is an uploaded or remote file.
 *
 * `attachment` stops the browser rendering the file as a page on the API's own
 * origin. It does not affect `<img>`, `<audio>`, fetch or the mobile apps. The
 * sandbox policy covers old SVG logos, which still need to load in `<img>`.
 *
 * Nothing is cached unless the caller then sets a Cache-Control of its own, which
 * only photos and logos may do (see cacheControlForKey).
 */
export function setFileResponseHeaders(
  res: ServerResponse,
  contentType: string | null | undefined,
): void {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  res.setHeader('Content-Type', PASS_THROUGH.test(type) ? type : 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
}
