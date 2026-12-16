/**
 * Google Maps "Share" gives a short link (https://maps.app.goo.gl/...) that
 * says nothing about the place until it is followed, which a browser page
 * cannot do across origins. This follows it on the server.
 *
 * The link comes from the request, so only Google's short-link hosts are ever
 * contacted; every redirect is checked before it is followed.
 */
const SHORT_LINK_HOSTS = new Set(['maps.app.goo.gl', 'goo.gl', 'g.co']);
const GOOGLE_HOST = /^(?:www\.|maps\.)?google\.(?:com|[a-z]{2}|com?\.[a-z]{2})$/;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 5000;

function parseHttpsUrl(value: string, base?: URL): URL | null {
  try {
    const url = new URL(value, base);
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

export const isShortMapLink = (value: string): boolean => {
  const url = parseHttpsUrl(value);
  return url !== null && SHORT_LINK_HOSTS.has(url.hostname);
};

/** The full Google Maps address behind a short link, or null when there is none. */
export async function resolveShortMapLink(link: string): Promise<string | null> {
  let url = parseHttpsUrl(link);
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  for (let i = 0; url && i <= MAX_REDIRECTS; i += 1) {
    if (GOOGLE_HOST.test(url.hostname)) return url.href;
    if (!SHORT_LINK_HOSTS.has(url.hostname)) return null;
    let location: string | null;
    try {
      const response = await fetch(url, { redirect: 'manual', signal });
      location = response.headers.get('location');
      await response.body?.cancel();
    } catch {
      return null; // Unreachable or too slow: the page shows no preview.
    }
    url = location ? parseHttpsUrl(location, url) : null;
  }
  return null;
}
